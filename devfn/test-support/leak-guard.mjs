// DevFn test leak guard.
//
// A DevFn wrapper detaches into its own session, so stopping the test runner's process
// group never stops it, and a temp directory a test forgets stays in the shared temp
// folder. This guard gives each Vitest run its own temp root and each test file its own
// folder inside that root, and marks the processes the run starts. When a test file's
// hooks have finished, and again when the run ends or is interrupted, it lists every
// process and temp entry the file or run left behind and fails, then stops those
// processes and removes the folders so a failing run leaves nothing behind either.
//
// A process belongs to a file or run when it inherited its marker, has verified descent
// from its worker, runner or marked or recorded launch, or matches a recorded PID and start. Paths
// under a private temp root or registered directory can flag a process for reporting.
//
// Node built-ins only: DevFn packages also install and test on their own, without the
// workspace's node_modules.

import { ChildProcess, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { appendFileSync, chmodSync, closeSync, constants, existsSync, fstatSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync, writeSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const RUN_MARKER = "SFN_TEST_LEAK_GUARD_RUN";
export const FILE_MARKER = "SFN_TEST_LEAK_GUARD_FILE";
export const ROOT_VARIABLE = "SFN_TEST_LEAK_GUARD_ROOT";
/** The temp folder the outermost guarded run started with, where machine-wide test locks live (shared-locks.mjs). */
export const ORIGINAL_TEMP_VARIABLE = "SFN_TEST_LEAK_GUARD_ORIGINAL_TMPDIR";
const MAIN_PID_VARIABLE = "SFN_TEST_LEAK_GUARD_MAIN_PID";
const TEMP_VARIABLES = ["TMPDIR", "TMP", "TEMP"];
// Kept short: a Unix socket path, such as tsx's IPC pipe in TMPDIR, has room for about 103
// bytes on macOS, whose temp folder already takes about 50.
const ROOT_PREFIX = "devfn-tests-";
const FILE_PREFIX = "f-";
// Files the guard keeps in the run's root for registered directories, locks, test file
// folders and process identities.
const DIRECTORY_RECORD = ".leak-guard-directories";
const LOCK_RECORD = ".leak-guard-locks";
const FOLDER_RECORD = ".leak-guard-folders";
const RUN_RECORD = ".leak-guard-run";
const LAUNCH_RECORD = ".leak-guard-launches";
const LAUNCH_FAILURE_PREFIX = ".leak-guard-launch-failure-";
const LAUNCH_INTENT_PREFIX = ".leak-guard-launch-intent-";
const LAUNCH_ID = /^[0-9a-f]{16}$/;
const isLaunchFailure = (name) => name.startsWith(LAUNCH_FAILURE_PREFIX) && /^\d+-[0-9a-f]{16}$/.test(name.slice(LAUNCH_FAILURE_PREFIX.length));
const isLaunchIntent = (name) => name.startsWith(LAUNCH_INTENT_PREFIX) && LAUNCH_ID.test(name.slice(LAUNCH_INTENT_PREFIX.length));
const isGuardRecord = (name) => [DIRECTORY_RECORD, LOCK_RECORD, FOLDER_RECORD, RUN_RECORD, LAUNCH_RECORD].includes(name) ||
  isLaunchFailure(name) || isLaunchIntent(name) || (name.endsWith(".tmp") && isLaunchIntent(name.slice(0, -4)));
// Entries a tool creates in TMPDIR for its own reuse rather than for a test: Node's compile
// cache and tsx's per-user cache, which the tsx loader that runs TypeScript fixtures names
// exactly so. Any other entry, such as a test's own mkdtemp("tsx-") folder, is a leftover.
const TOOL_CACHES = ["node-compile-cache", `tsx-${process.geteuid?.() ?? os.userInfo().username}`];
const isToolCache = (name) => TOOL_CACHES.includes(name);

/**
 * Links the tool caches of the original temp folder into a new temp folder, so tools started
 * with TMPDIR pointing there keep reusing them. Removing the folder removes only the links.
 */
function linkToolCaches(directory, original) {
  if (!original) return;
  for (const name of TOOL_CACHES) {
    try {
      const target = path.join(original, name);
      mkdirSync(target, { recursive: true });
      symlinkSync(target, path.join(directory, name), "dir");
    } catch { /* the tool then fills a cache of its own in the folder */ }
  }
}
const FILE_GRACE_MS = 3_000;
const RUN_GRACE_MS = 5_000;
const STOP_GRACE_MS = 2_000;
// How long the guard keeps stopping processes that appear while it stops a scope's processes.
const STOP_DEADLINE_MS = 10_000;
// How many times the exit cleanup lists and kills the run's processes.
const EXIT_ROUNDS = 3;
const MAX_LISTED = 40;

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// The guard runs the system ps and lsof even while a test points PATH at stubs, and gives them
// no marker and no temp variables, so they never match themselves.
const TOOL_PATH = ["/bin", "/usr/bin", "/usr/sbin", "/sbin", process.env.PATH].filter(Boolean).join(path.delimiter);
const toolEnv = () => ({ PATH: TOOL_PATH, LC_ALL: "C" });

function run(command, args, timeout = 15_000, env = toolEnv()) {
  // A signal sent to this process's group, as turbo cancels a task, also reaches a tool the guard
  // is running then. A listing cut short that way would read as nothing left, so the tool runs
  // again. A tool that times out reports an error instead and is not run again.
  for (let attempt = 1; ; attempt += 1) {
    const result = spawnSync(command, args, { encoding: "utf8", env, timeout, maxBuffer: 64 * 1024 * 1024 });
    if (result.error) return undefined;
    if (!result.signal || attempt === 3) return result;
  }
}

/** The spellings of a directory a process can show: as given, resolved, and with or without macOS's /private prefix. */
export function pathAliases(directory) {
  const spellings = new Set([directory]);
  try { spellings.add(realpathSync(directory)); } catch { /* already removed */ }
  for (const spelling of [...spellings]) {
    if (spelling.startsWith("/private/")) spellings.add(spelling.slice("/private".length));
    else if (/^\/(?:tmp|var)(?:\/|$)/.test(spelling)) spellings.add(`/private${spelling}`);
  }
  return [...spellings];
}

/** Elapsed time from `ps -o etime` ([[dd-]hh:]mm:ss) in seconds. */
function elapsedSeconds(value) {
  const [days, clock] = value.includes("-") ? value.split("-") : ["0", value];
  return clock.split(":").map(Number).reduce((total, part) => total * 60 + part, 0) + Number(days) * 86_400;
}

let clockTicks;
function linuxClockTicks() {
  clockTicks ??= auxClockTicks() ?? (Number(run("getconf", ["CLK_TCK"])?.stdout.trim()) || 100);
  return clockTicks;
}

/**
 * AT_CLKTCK (17) from the auxiliary vector the kernel gave this process, on a 64-bit system: the
 * rate getconf CLK_TCK reports, read without starting a process, so that a passing run starts none
 * of the guard's own to exit beside the tests it watches. Undefined when it cannot be read.
 */
function auxClockTicks() {
  if (!process.arch.includes("64")) return undefined;
  try {
    const auxv = readFileSync("/proc/self/auxv");
    const word = (at) => (os.endianness() === "LE" ? auxv.readBigUInt64LE(at) : auxv.readBigUInt64BE(at));
    for (let at = 0; at + 16 <= auxv.length; at += 16) if (word(at) === 17n) return Number(word(at + 8)) || undefined;
  } catch { /* read with getconf instead */ }
  return undefined;
}

// The states proc(5) lists for a Linux process; a stat line showing any other is not well formed.
const LINUX_STATES = /^[RSDZTtWXxKPI]$/;
const WHOLE = /^\d+$/;

/**
 * /proc/<pid>/stat read: the process ID, parent, group, start (field 22, in clock ticks since
 * boot) and whether it is a zombie. Undefined when the text is not well formed: no " (" and ")"
 * around the name, too few fields, an ID or start that is not a whole number, an unknown state.
 * Every reader of stat takes such a line as a read that failed, never as an answer.
 */
function parseStat(text) {
  const open = text.indexOf(" (");
  const close = text.lastIndexOf(")");
  if (open < 1 || close < open || text[close + 1] !== " ") return undefined;
  const fields = text.slice(close + 2).trimEnd().split(" ");
  const numbers = [text.slice(0, open), fields[1], fields[2], fields[19]];
  if (!LINUX_STATES.test(fields[0]) || !numbers.every((value) => WHOLE.test(value ?? ""))) return undefined;
  const [pid, ppid, pgid, started] = numbers.map(Number);
  return { pid, ppid, pgid, started, zombie: /^[ZXx]$/.test(fields[0]) };
}

function listLinux() {
  let names;
  try { names = readdirSync("/proc"); } catch { return undefined; }
  let uptime;
  try { uptime = Number(readFileSync("/proc/uptime", "utf8").split(" ")[0]); } catch { uptime = undefined; }
  const processes = [];
  // A read of one of a process's files gives its text; null once the process has exited (ENOENT,
  // ESRCH); undefined when it is another user's (EACCES, EPERM), which the guard cannot have
  // started. Any other failure (EIO, EMFILE, say) fails the listing: the process it was reading
  // may still run, with what ties it to the run unread.
  let failed = false;
  const read = (pid, file, link = false) => {
    try { return link ? readlinkSync(`/proc/${pid}/${file}`) : readFileSync(`/proc/${pid}/${file}`, "utf8"); } catch (error) {
      if (["ENOENT", "ESRCH"].includes(error?.code)) return null;
      if (!["EACCES", "EPERM"].includes(error?.code)) failed = true;
      return undefined;
    }
  };
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    const stat = read(pid, "stat");
    if (failed) return undefined;
    if (stat === null || stat === undefined) continue;
    // A stat read but not well formed (empty, say) fails the listing: the process it names may still run.
    const parsed = parseStat(stat);
    if (parsed?.pid !== pid) return undefined;
    if (parsed.zombie) continue;
    // Arguments and variables stay NUL-separated, so a value with a space in it stays one value.
    const [argv, environment, cwd] = [read(pid, "cmdline"), read(pid, "environ"), read(pid, "cwd", true)];
    if (failed) return undefined;
    if ([argv, environment, cwd].includes(null)) continue;
    const { ppid, pgid, started } = parsed;
    const elapsed = uptime === undefined ? undefined : Math.max(0, Math.floor(uptime - started / linuxClockTicks()));
    // `command` is the arguments joined with spaces, for reports and matching a program name.
    // `started`, field 22 of stat, tells this process from a later one given its ID (stillRunning).
    processes.push({ pid, ppid, pgid, elapsed, started, command: (argv ?? "").replaceAll("\0", " ").trim(), argv: argv ?? "", environment: environment ?? "", separated: true, cwd });
  }
  return processes;
}

// ps -o lstart, the second a process started, in UTC and the C locale ("Thu Nov 12 02:42:52 2026"). It
// is read from the process, not counted back from the time of the listing, so every reading of
// one process's start is the same.
const UTC_TOOL_ENV = () => ({ ...toolEnv(), TZ: "UTC0" });
const LSTART = String.raw`(\S+\s+\S+\s+\d+\s+\d+:\d+:\d+\s+\d+)`;
const DARWIN_START_PREFIX = "darwin-utc:";
const darwinStart = (lstart) => DARWIN_START_PREFIX + lstart.replaceAll(/\s+/g, " ");
const darwinStartTime = (start) => typeof start === "string" && start.startsWith(DARWIN_START_PREFIX)
  ? Date.parse(`${start.slice(DARWIN_START_PREFIX.length)} UTC`) : NaN;
// ps -o pid=,ppid=,pgid=,stat=,lstart= and, optionally, command=. stat starts with one of the states ps(1) lists,
// or "?" for a process ps catches as it starts or exits (its command then shows only "(name)"): a
// process that may still run, not a zombie, and a line as well formed as any other.
const PS_LINE = new RegExp(String.raw`^\s*(\d+)\s+(\d+)\s+(\d+)\s+([IRSTUZ?]\S*)\s+${LSTART}(?:\s(.*))?$`);

/**
 * A line of that ps output read: as parseStat reads a Linux stat, or undefined when it is not
 * well formed, which every reader takes as a read that failed. ps escapes a newline in a command.
 */
function parsePsLine(line) {
  const match = PS_LINE.exec(line);
  if (!match) return undefined;
  const [pid, ppid, pgid] = match.slice(1, 4).map(Number);
  return { pid, ppid, pgid, started: darwinStart(match[5]), zombie: match[4].startsWith("Z"), command: (match[6] ?? "").trim() };
}

function listDarwin(sinceMs) {
  const columns = ["-o", "pid=", "-o", "ppid=", "-o", "pgid=", "-o", "etime=", "-o", "stat=", "-o", "lstart=", "-o", "command="];
  const plain = run("ps", ["-A", "-ww", ...columns], 15_000, UTC_TOOL_ENV());
  // -E appends each process's initial environment to its command; it is read only to find the marker.
  const withEnvironment = run("ps", ["-A", "-ww", "-E", ...columns], 15_000, UTC_TOOL_ENV());
  // A listing cut short (a signal) or that failed fails this one: with -E it carries each process's marker.
  if ([plain, withEnvironment].some((result) => !result || result.status !== 0 || result.signal)) return undefined;
  const line = new RegExp(`^\\s*(\\d+)\\s+(\\d+)\\s+(\\d+)\\s+(\\S+)\\s+(\\S+)\\s+${LSTART}(?:\\s(.*))?$`);
  const parse = (output) => new Map(output.split("\n").flatMap((text) => {
    const match = line.exec(text);
    return match ? [[Number(match[1]), { ppid: Number(match[2]), pgid: Number(match[3]), elapsed: elapsedSeconds(match[4]), state: match[5], started: darwinStart(match[6]), text: match[7] ?? "" }]] : [];
  }));
  // A line of the plain listing that is not well formed fails it: the process it names may still run.
  // (ps escapes a newline in a command; one in an environment may split the -E listing, which only adds to the plain one.)
  if (plain.stdout.split("\n").some((text) => text.trim() && !line.test(text))) return undefined;
  const commands = parse(plain.stdout);
  const environments = parse(withEnvironment.stdout);
  const processes = [];
  for (const [pid, entry] of commands) {
    // The listing shows the ps that made it, a child of this process.
    if (entry.state.startsWith("Z") || pid === plain.pid || pid === withEnvironment.pid) continue;
    const withEnv = environments.get(pid);
    const full = withEnv?.started === entry.started ? withEnv.text : "";
    // `started`, its absolute start, tells this process from a later one given its ID (stillRunning).
    processes.push({ pid, ppid: entry.ppid, pgid: entry.pgid, elapsed: entry.elapsed, started: entry.started, command: entry.text.trim(), environment: full.startsWith(entry.text) ? full.slice(entry.text.length) : "", cwd: undefined });
  }
  // Working directories come from lsof, for processes started since the run began only.
  const window = Math.ceil((Date.now() - sinceMs) / 1000) + 5;
  const recent = processes.filter((entry) => entry.elapsed <= window && entry.pid !== process.pid);
  if (recent.length > 0) {
    const lsof = run("lsof", ["-nP", "-a", "-d", "cwd", "-Fpn", "-p", recent.map((entry) => entry.pid).join(",")]);
    // lsof exits 1 when a process has exited meanwhile; one that failed or was cut short fails the
    // listing, since on macOS a working directory may be all that ties a process to the run.
    if (!lsof || lsof.signal) return undefined;
    const byPid = new Map(processes.map((entry) => [entry.pid, entry]));
    let current;
    for (const line of lsof?.stdout.split("\n") ?? []) {
      if (line.startsWith("p")) current = byPid.get(Number(line.slice(1)));
      else if (line.startsWith("n") && current) current.cwd = line.slice(1);
    }
  }
  return processes;
}

/** Every process visible to this user, or undefined where the platform has no supported listing. */
export function listProcesses(sinceMs = 0) {
  const list = { linux: listLinux, darwin: () => listDarwin(sinceMs) }[process.platform];
  // A listing that fails, on a read error or a line that is not well formed, is taken again a few times.
  for (let tries = 0; list && tries < IDENTITY_TRIES; tries += 1) {
    const listed = list();
    if (listed) return listed;
  }
  return undefined;
}

/** Whether the guard can list processes here; where it can, a listing that fails fails the scope. */
const SUPPORTED = ["linux", "darwin"].includes(process.platform);
const FAILED_NOTE = "Listing processes failed every time the guard tried, so it could not tell which processes remain, and fails.";
const LAUNCH_READ_NOTE = "Reading launch records failed";

function ancestorsOf(pid, processes) {
  const byPid = new Map(processes.map((entry) => [entry.pid, entry]));
  const ancestors = new Set();
  for (let current = byPid.get(pid); current && current.ppid > 0 && !ancestors.has(current.ppid); current = byPid.get(current.ppid)) ancestors.add(current.ppid);
  return ancestors;
}

const startOrder = (start) => typeof start === "number" ? start : darwinStartTime(start);

function descendantsOf(parents, processes, acceptsLink) {
  if (parents.length === 0) return new Set();
  const byPid = new Map(processes.map((entry) => [entry.pid, entry]));
  const children = new Map();
  for (const entry of processes) {
    const { pid, ppid } = entry;
    const parent = byPid.get(ppid);
    // A split snapshot can show a PPID that has since been reused for a younger process.
    if (!parent || startOrder(entry.started) < startOrder(parent.started) || (acceptsLink && !acceptsLink(entry, parent))) continue;
    if (!children.has(ppid)) children.set(ppid, []);
    children.get(ppid).push(pid);
  }
  const descendants = new Set();
  for (const pending = parents.flatMap((pid) => children.get(pid) ?? []); pending.length > 0;) {
    const next = pending.pop();
    if (descendants.has(next)) continue;
    descendants.add(next);
    pending.push(...(children.get(next) ?? []));
  }
  return descendants;
}

function verifiedDescendants(parents, possible, processes, readAncestry) {
  if (possible.size === 0) return new Set();
  let states;
  return descendantsOf(parents, processes, (child, parent) => {
    if (!possible.has(child.pid)) return false;
    // macOS reports starts to the second. An equal start needs a fresh read of both
    // identities and the PPID to distinguish a live parent from a reused PID.
    if (!readAncestry) return startOrder(child.started) > startOrder(parent.started);
    states ??= readAncestry([...parents, ...possible]);
    return identityOf(parent, states)?.same && identityOf(child, states)?.same &&
      states.get(child.pid).ppid === parent.pid;
  });
}

// How the guard reads a path out of a command line or environment. Linux's /proc keeps each
// argument and variable whole, NUL-separated, so a path is a whole argument, after a `KEY=` or
// `--option=` prefix and `file://`, or a whole variable's value, which only a variable known to
// hold a `:`-separated list (LIST_VARIABLES) splits.
//
// macOS's ps listing joins arguments and variables with spaces, so there a value starts after
// whitespace, a quote, an assignment prefix, `file://` or a `:` list separator, and runs to the
// next of those. Such a listing cannot show where a value with a space, quote or `:` in it starts
// or ends: `node /x <root>/y` may be one argument `/x <root>/y`, and `<root> copy/y` another
// path, whether or not those paths exist. So every match there is ambiguous: it fails a run, but
// owns a process only with independent evidence (see attributeProcesses). Nothing else ends a path: `;`, `(`, `[`, `-`, `.` and non-ASCII letters may all be part of a
// file name, so `/x/repo;other` and `/x/repo-dev-42` are not under `/x/repo`.
const SEPARATOR = /[\s"'`]/;
const LIST_SEPARATOR = ":";
const ASSIGNMENT = /^[^/=:]*=/;
const LIST_VARIABLES = new Set(["PATH", "NODE_PATH", "LD_LIBRARY_PATH", "DYLD_LIBRARY_PATH", "DYLD_FALLBACK_LIBRARY_PATH", "LIBRARY_PATH", "MANPATH", "PYTHONPATH", "CLASSPATH", "PKG_CONFIG_PATH", "GOPATH"]);
// What may come between the start of a value and a path in it.
const isValuePrefix = (text) => text.endsWith(LIST_SEPARATOR) || /^(?:[^/=:]*=)?(?:file:\/\/)?$/i.test(text);

/** The value without trailing slashes, keeping a lone `/`. Linear, unlike a trailing-slash regex. */
function trimTrailingSlashes(value) {
  let end = value.length;
  while (end > 1 && value[end - 1] === "/") end -= 1;
  return value.slice(0, end);
}

// Path containment. Every test of whether a value a process shows names a path under a root is
// in this section, up to "End of path containment": classifyValue decides it, and everything
// else uses its result. A self-test checks that no such test is made anywhere else.
const isPathUnder = (value, root) => value === root || value.startsWith(`${root}/`);
/**
 * An absolute value with its `.` and `..` segments and repeated slashes resolved as the system
 * resolves them, so `<root>/../other` is not under `<root>`: `..` goes up from where the path so
 * far really is, through a symbolic link where one is. Undefined when the system could not
 * follow it: the path before a `..` is missing or not a directory, as in `/dev/null/../x`.
 * Every named path goes through this.
 */
function normalPath(value) {
  if (!value.startsWith("/")) return value;
  let current = "/";
  for (const segment of value.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      try {
        current = realpathSync.native(current);
        if (!statSync(current).isDirectory()) return undefined;
      } catch { return undefined; }
      current = path.posix.dirname(current);
    } else current = path.posix.join(current, segment);
  }
  return current;
}

const DOT_DOT = /(?:^|\/)\.\.(?:\/|$)/;

/** `value` spelled from `root` when it is at or under one of root's spellings, else undefined. */
function respelled(value, root) {
  if (value === undefined || isPathUnder(value, root)) return value;
  const alias = pathAliases(root).find((spelling) => isPathUnder(value, spelling));
  return alias === undefined ? undefined : `${root}${value.slice(alias.length)}`;
}

const NONE = Object.freeze({ kind: "none" });
const FILE_URL = /^file:/i;

/**
 * How one value a process shows names a path at or under `root`: a whole /proc argument or
 * variable value, a working directory, or a value read out of a macOS listing. Returns
 * `{ kind, path }`, `path` spelled from `root`:
 *
 * - "exact" when every reading of the value is a path under `root`, so it may justify a signal;
 * - "ambiguous" when only some readings are, or when the value cannot be read for certain: it is
 *   reported and fails the run, but is never signalled on its own;
 * - "none" when no reading is.
 *
 * A `file:` URL is read as a URL first, percent-decoding included, so `file://<root>/%2e%2e/x` is
 * `<root>/../x`, which is not under `<root>`; one Node cannot decode is ambiguous when its text
 * names a path under `root`. A `..` is then read two ways: as the system resolves it, through
 * symbolic links (normalPath), and lexically, as Node resolves its script. Both readings of
 * `<root>/link/../x` may lie under `<root>` even where they differ, and then it is exact.
 */
export function classifyValue(raw, root) {
  let value = raw;
  if (FILE_URL.test(value)) {
    try { value = fileURLToPath(value); } catch { return undecodableUrl(value, root); }
  }
  if (!value.startsWith("/")) return NONE;
  if (!DOT_DOT.test(value)) {
    const normal = normalPath(value);
    return isPathUnder(normal, root) ? { kind: "exact", path: normal } : NONE;
  }
  const physical = respelled(normalPath(value), root);
  const lexical = respelled(trimTrailingSlashes(path.posix.normalize(value)), root);
  if (physical === undefined && lexical === undefined) return NONE;
  return { kind: physical !== undefined && lexical !== undefined ? "exact" : "ambiguous", path: physical ?? lexical };
}

/** A `file:` URL that fileURLToPath rejects, such as one with an encoded `/`: ambiguous when its decoded text names a path under `root`. */
function undecodableUrl(value, root) {
  let text = value.replace(/^file:(?:\/\/)?/i, "");
  try { text = decodeURIComponent(text); } catch { /* read as written */ }
  if (!text.startsWith("/")) return NONE;
  const lexical = respelled(trimTrailingSlashes(path.posix.normalize(text)), root);
  return lexical === undefined ? NONE : { kind: "ambiguous", path: lexical };
}

/** Whether a whole path, such as a Compose project's working directory, is at or under one of `roots`. */
const isUnder = (candidate, roots) => roots.some((root) => classifyValue(candidate, root).kind === "exact");

/** The values of a NUL-separated /proc listing that may be paths. */
function separatedValues(text, environment) {
  return text.split("\0").flatMap((field) => {
    if (!environment) return [field.replace(ASSIGNMENT, "")];
    const at = field.indexOf("=");
    if (at <= 0) return [];
    const value = field.slice(at + 1);
    return LIST_VARIABLES.has(field.slice(0, at)) ? value.split(LIST_SEPARATOR) : [value];
  });
}

/**
 * The paths at or under `root` that `text` names, each `ambiguous` when it comes from a
 * space-joined listing, which cannot show where a value starts or ends.
 *
 * In such a listing, a value that stops at a separator may go on past it: `node <root>/.. sibling/x`
 * may name `<root>/..` or `<root>/.. sibling/x`, and `node <root> copy/x` `<root>` or `<root> copy/x`.
 * So the value is read up to the separator and up to each later separator before the next `/`
 * (continuations), and it names a path under `root` when any of those readings does.
 */
function namedPaths(text, root, { separated = false, environment = false } = {}) {
  if (separated) {
    return separatedValues(text, environment).flatMap((raw) => {
      const { kind, path: named } = classifyValue(raw, root);
      return kind === "none" ? [] : [{ path: named, ambiguous: kind === "ambiguous" }];
    });
  }
  const paths = [];
  for (let at = text.indexOf(root); at !== -1; at = text.indexOf(root, at + 1)) {
    let start = at;
    while (start > 0 && !SEPARATOR.test(text[start - 1])) start -= 1;
    const prefix = text.slice(start, at);
    if (!isValuePrefix(prefix)) continue;
    // From the end of `root`, so a root with a space in it still matches.
    let end = at + root.length;
    while (end < text.length && !SEPARATOR.test(text[end]) && text[end] !== LIST_SEPARATOR) end += 1;
    // A value after a `file:` or `file://` scheme, in any case, is read as that URL. Its whitespace
    // is encoded, so that a reading cut short after a space keeps that space, as the URL it may be
    // part of does (`file://<root>/%2e%2e /x` is `<root>/.. /x`), instead of losing it to URL parsing.
    const url = /file:(?:\/\/)?$/i.exec(prefix)?.[0] ?? "";
    const readable = (reading) => (url ? `${url}${reading.replaceAll(/\s/g, encodeURIComponent)}` : reading);
    const readings = [text.slice(at, end), ...(end < text.length ? continuations(text, at, end) : [])];
    const under = readings.map((reading) => classifyValue(readable(reading), root)).find(({ kind }) => kind !== "none");
    if (under) paths.push({ path: under.path, ambiguous: true });
  }
  return paths;
}

const MAX_CONTINUATIONS = 32;

/** The texts from `at` to each separator after `end`, then to the next `/` or the end of `text`. */
function continuations(text, at, end) {
  const slash = text.indexOf("/", end);
  const stop = slash === -1 ? text.length : slash;
  const ends = [];
  for (let index = end + 1; index < stop && ends.length < MAX_CONTINUATIONS; index += 1) if (SEPARATOR.test(text[index]) || text[index] === LIST_SEPARATOR) ends.push(index);
  return [...ends, stop].map((index) => text.slice(at, index));
}
// End of path containment.

/**
 * The paths at or under `root` that `text` names. With `separated`, the text is NUL-separated,
 * as Linux's /proc keeps it, and `environment` says it holds variables rather than arguments.
 */
export function pathsNamedUnder(text, root, options) {
  return namedPaths(text, root, options).map(({ path: named }) => named);
}

/**
 * How a process names a path under the given roots in its command, environment or working
 * directory: "exact", "ambiguous" when it names one only in a value classifyValue cannot read for
 * certain or in a space-joined listing, or undefined.
 */
function namesPathUnder(entry, roots) {
  return roots.some((root) =>
    (entry.cwd !== undefined && classifyValue(entry.cwd, root).kind !== "none") ||
    namedPaths(entry.argv ?? entry.command, root, { separated: entry.separated }).length > 0 ||
    namedPaths(entry.environment, root, { separated: entry.separated, environment: true }).length > 0
  );
}

/**
 * A scope's marker, launch records and verified descendants establish ownership. Verified
 * active peers, peer launch records and their verified descendants suppress unrelated reports. A path
 * alone can only be reported. The guard's process, its ancestors and `excluded` processes
 * are never included, though their descendants may be.
 */
export function attributeProcesses(processes, {
  marker, roots, parent, run, file, launches, otherLaunches, activePeer, readAncestry, onlyNamedPaths = false, excluded = () => false, vouch = () => false,
}) {
  const ancestors = ancestorsOf(process.pid, processes);
  const markers = Array.isArray(marker) ? marker : [marker];
  const outsideScope = (entry) => entry.pid === process.pid || ancestors.has(entry.pid);
  const peerMarkers = (environment) => run ? environment.filter((value) => value.startsWith(`${RUN_MARKER}=`) && value !== `${RUN_MARKER}=${run}`) : [];
  const hasOtherFileMarker = (environment) => file && peerMarkers(environment).length === 0 &&
    environment.some((value) => value.startsWith(`${FILE_MARKER}=`) && value !== `${FILE_MARKER}=${file}`);
  const recorded = processes.filter((entry) => launches?.has(keyOf(entry)) && !outsideScope(entry)).map(({ pid }) => pid);
  const direct = new Set(recorded);
  const descentRoots = new Set(recorded);
  if (parent !== undefined) descentRoots.add(parent);
  for (const entry of processes) {
    const environment = environmentEntries(entry);
    if (!markers.some((value) => environment.includes(value))) continue;
    direct.add(entry.pid);
    if (!outsideScope(entry) && !excluded(entry) && !(onlyNamedPaths && hasOtherFileMarker(environment))) descentRoots.add(entry.pid);
  }
  const parents = [...descentRoots];
  const possible = descendantsOf(parents, processes);
  const confirmed = processes.some((entry) => possible.has(entry.pid) && !direct.has(entry.pid) && !outsideScope(entry) && !excluded(entry))
    ? verifiedDescendants(parents, possible, processes, readAncestry)
    : new Set();
  const owned = [];
  const ambiguous = [];
  let peerTree;
  const readPeerTree = () => {
    const records = otherLaunches?.();
    const pids = processes.filter((entry) => records?.has(keyOf(entry)) ||
      peerMarkers(environmentEntries(entry)).some((marker) => activePeer?.(marker, entry))).map(({ pid }) => pid);
    return new Set([...pids, ...verifiedDescendants(pids, descendantsOf(pids, processes), processes, readAncestry)]);
  };
  for (const entry of processes) {
    if (outsideScope(entry) || excluded(entry)) continue;
    const environment = environmentEntries(entry);
    const otherFile = hasOtherFileMarker(environment);
    if (onlyNamedPaths && otherFile) continue;
    const linked = direct.has(entry.pid) || confirmed.has(entry.pid);
    if (linked && !onlyNamedPaths) {
      owned.push(entry);
      continue;
    }
    if (!linked && otherFile) continue;
    const named = namesPathUnder(entry, roots);
    const uncertainAncestry = possible.has(entry.pid) && !linked;
    if (!named && (onlyNamedPaths || !uncertainAncestry)) continue;
    if (!linked && peerTree === undefined) peerTree = readPeerTree();
    if (!linked && peerTree?.has(entry.pid)) continue;
    if (linked || (peerMarkers(environment).length === 0 && vouch(entry))) owned.push(entry);
    else ambiguous.push(entry);
  }
  return { owned, ambiguous };
}

/** The processes a scope owns and may signal (see attributeProcesses). */
export function ownedProcesses(processes, scope) {
  return attributeProcesses(processes, scope).owned;
}

/** Reconcile launches published after enumeration with the same birth check used before signals. */
export function classifyProcessSnapshot(list, scope) {
  const listing = list();
  const evidence = scope();
  if (!listing) return undefined;
  if (!evidence.launches?.size) return attributeProcesses(listing, evidence);
  const byPid = new Map(listing.map((entry) => [entry.pid, entry]));
  const missing = [...evidence.launches.values()].filter(({ pid, started }) => byPid.get(pid)?.started !== started);
  if (missing.length === 0) return attributeProcesses(listing, evidence);

  const states = (evidence.readAncestry ?? processStates)(missing.map(({ pid }) => pid));
  const unresolved = [];
  const live = [];
  for (const record of missing) {
    const identity = identityOf(record, states);
    if (identity?.same) live.push(states.get(record.pid));
    else if (!identity) {
      const listed = byPid.get(record.pid);
      // The listing can predate this launch, so an older occupant cannot rule it out.
      if (listed && startOrder(listed.started) > startOrder(record.started)) continue;
      unresolved.push({ ...record, command: "Recorded launch: current identity could not be read." });
    }
  }
  // A fresh listing can supply command and directory details for a matching identity. If it still
  // misses the process, a run or file can use the verified identity alone. Directory cleanup also
  // needs a path match, so it can only report the launch when those details are unavailable.
  const refreshed = live.length > 0 ? new Map((list() ?? []).map((entry) => [keyOf(entry), entry])) : new Map();
  for (const state of live) {
    const listed = refreshed.get(keyOf(state));
    if (!listed && evidence.onlyNamedPaths) {
      unresolved.push({ ...state, command: "Recorded launch: directory match could not be checked." });
    } else {
      byPid.set(state.pid, listed ?? { ...state, command: state.command || "Recorded launch: process details unavailable.", environment: "" });
    }
  }
  const processes = [...byPid.values()];
  const classified = attributeProcesses(processes, evidence);
  const ancestors = ancestorsOf(process.pid, processes);
  for (const entry of unresolved) {
    if (entry.pid !== process.pid && !ancestors.has(entry.pid)) classified.ambiguous.push(entry);
  }
  return classified;
}

const environmentEntries = (entry) => entry.environment.split(entry.separated ? "\0" : /\s+/);

/**
 * Stops processes attributed to this scope that name the given directories, including the
 * detached process groups they lead. Returns processes still running and matches whose
 * ownership could not be verified. `sinceMs` bounds the working-directory lookup to recent starts.
 */
export async function stopProcessesUnder(directories, sinceMs = 0) {
  const roots = directories.flatMap(pathAliases);
  const run = process.env[RUN_MARKER];
  const root = process.env[ROOT_VARIABLE];
  const file = process.env[FILE_MARKER];
  const evidence = launchEvidence(root, run, file);
  const marker = [run && `${RUN_MARKER}=${run}`, file && `${FILE_MARKER}=${file}`].filter(Boolean);
  const parent = file && process.env[MAIN_PID_VARIABLE] === String(process.pid) ? undefined : process.pid;
  const classify = keepingLast(() => classifyProcessSnapshot(() => listProcesses(sinceMs), () => ({
    roots, run, file, parent, marker, onlyNamedPaths: true, ...evidence.scope(),
  })));
  const listed = classify();
  if (classify.failed) throw new Error(FAILED_NOTE);
  // A peer worker can still be finishing its exit after its runner is gone. Give report-only
  // matches a chance to exit, just as the file and run checks do, without signalling them.
  const settled = listed?.ambiguous.length ? await settle(classify, STOP_GRACE_MS, listed) : listed;
  const { unstopped, reported } = await stopAndReport(classify, settled);
  const ambiguous = reported?.ambiguous ?? [];
  const notes = evidence.reportNotes(ambiguous);
  if (classify.stale) notes.push(STALE_NOTE);
  return { unstopped, ambiguous, notes };
}

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (error) { return error?.code === "EPERM"; } };

let ownGroup;
/** This process's group, which the guard never signals: the runner and its siblings are in it. */
function ownProcessGroup() {
  ownGroup ??= Number(run("ps", ["-o", "pgid=", "-p", String(process.pid)])?.stdout.trim()) || undefined;
  return ownGroup;
}

/**
 * Signals each process the guard can tell, just before it signals it, is still the process its
 * listing found: the same process ID with the same start (identityOf, read for all of them at
 * once), running and not a zombie. A process that leads its own group (a detached wrapper) is
 * signalled with its whole group, which holds only what it started. Before SIGTERM, after which
 * its leader may exit and leave the group behind, the guard records which processes are in it
 * (witnessGroup) and signals it only if the leader is still itself after that. SIGKILL goes to
 * the group at once: it ends all of it together, leaving nothing to link to the leader later,
 * and a read of the group first would only give the leader time to exit. Once a leader has
 * exited, its group is signalled only while it holds a process the guard recorded in it so
 * (inLeadersGroup) that a read of its own, just before the signal, shows is still that process
 * and still in the group; otherwise none of it is. Every process the guard read or recorded in a
 * group it reached, signalled or not, goes to `held`, the scope's registry keyed by process ID
 * and start, which keeps it until a well-formed read shows it gone (resolveHeld): a signal can
 * fail, and one the guard did not send has no reason to end it. A group read only in part is held
 * as unresolved. A process ID that now names a process started at another time is never
 * signalled, nor is its group, and nor is a process whose start cannot be read. Returns those it
 * signalled, with the processes it held in a group it signalled.
 */
function signalAll(processes, signal, held = new Map()) {
  const group = ownProcessGroup();
  const signalled = [];
  const hold = (members) => { for (const member of members) held.set(keyOf(member), member); };
  const send = (entry, target, members = []) => {
    hold(members);
    signalled.push(entry, ...members);
    try { process.kill(target, signal); } catch { /* ESRCH: already gone; EPERM: what it reaches stays held */ }
  };
  let states = processStates(processes.map((entry) => entry.pid));
  for (const [index, entry] of processes.entries()) {
    const leads = entry.pgid === entry.pid && entry.pgid !== group;
    let current = identityOf(entry, states);
    // Reading a group takes a while, so the processes after it have their starts read again.
    const reread = () => { states = processStates(processes.slice(index + 1).map((later) => later.pid)); };
    if (current?.same && leads && current.pgid === entry.pid) {
      // The signal follows the last read of the leader at once. A leader that exits while its
      // group is read is taken as what a read of it now shows.
      const members = signal === "SIGTERM" ? witnessGroup(entry) : [...(groupWitnesses.get(keyOf(entry))?.values() ?? [])];
      if (members) send(entry, -entry.pid, members);
      if (signal === "SIGTERM") reread();
      if (members) continue;
      current = identityOf(entry);
    } else if (current?.same) {
      send(entry, entry.pid);
      continue;
    }
    if (leads && current?.exited) {
      const { members, complete, other } = exitedGroup(entry);
      if (members.some((member) => inLeadersGroup(entry, member) && identityOf(member)?.pgid === entry.pid)) send(entry, -entry.pid, members);
      else hold(members);
      // A group read only in part is not taken for all of it: its leader stands for the rest, as
      // unresolved. Once its ID names another process, its group may be a new one, and it leaves.
      if (complete || other) held.delete(keyOf(entry));
      else held.set(keyOf(entry), { ...entry, unresolvedGroup: true });
      reread();
    }
  }
  return signalled;
}

const keyOf = (entry) => `${entry.pid}:${entry.started}`;

// Per group leader (keyOf): the processes, by keyOf, a read showed in its group while it was itself.
const groupWitnesses = new Map();

/**
 * Whether `member` of the group `leader` led was recorded in that group while the leader was
 * itself (witnessGroup). Nothing else, such as when it started, links a process to a leader.
 */
function inLeadersGroup(leader, member) {
  return groupWitnesses.get(keyOf(leader))?.has(keyOf(member)) === true;
}

/**
 * Records which processes are in the group `entry` leads, as far as they can be read, and
 * returns them once `entry` is, after reading them, still itself: only then was the group read
 * the one it leads. Undefined otherwise.
 */
function witnessGroup(entry) {
  const { members } = groupMembers(entry.pid);
  if (!identityOf(entry)?.same) return undefined;
  const seen = groupWitnesses.get(keyOf(entry)) ?? new Map();
  for (const member of members) if (member.pid !== entry.pid) seen.set(keyOf(member), member);
  groupWitnesses.set(keyOf(entry), seen);
  return members.filter((member) => member.pid !== entry.pid);
}

/**
 * The running processes in group `pgid`, as listings record them, and whether that is all of
 * them: not when the listing fails, a line of it or a process's stat is not well formed
 * (parsePsLine, parseStat) or, on Linux, a stat cannot be read for any reason but that its
 * process has exited (ENOENT, ESRCH). A process whose stat was read is kept even when its command
 * line cannot be.
 */
function groupMembers(pgid) {
  if (process.platform === "linux") {
    let names;
    try { names = readdirSync("/proc"); } catch { return { members: [], complete: false }; }
    let complete = true;
    const members = names.filter((name) => /^\d+$/.test(name)).flatMap((name) => {
      let stat;
      try { stat = readFileSync(`/proc/${name}/stat`, "utf8"); } catch (error) {
        if (!["ENOENT", "ESRCH"].includes(error?.code)) complete = false;
        return [];
      }
      const parsed = parseStat(stat);
      if (parsed?.pid !== Number(name)) complete = false;
      if (parsed?.pid !== Number(name) || parsed.pgid !== pgid || parsed.zombie) return [];
      let command = "";
      try { command = readFileSync(`/proc/${name}/cmdline`, "utf8").replaceAll("\0", " ").trim(); } catch { /* listed without its command */ }
      return [{ pid: parsed.pid, ppid: parsed.ppid, pgid, started: parsed.started, command, environment: "" }];
    });
    return { members, complete };
  }
  const listing = process.platform === "darwin"
    ? run("ps", ["-A", "-ww", "-o", "pid=", "-o", "ppid=", "-o", "pgid=", "-o", "stat=", "-o", "lstart=", "-o", "command="], 15_000, UTC_TOOL_ENV())
    : undefined;
  if (!listing || listing.status !== 0) return { members: [], complete: false };
  let complete = true;
  const members = listing.stdout.split("\n").flatMap((line) => {
    const parsed = line.trim() ? parsePsLine(line) : null;
    if (parsed === undefined) complete = false;
    if (!parsed || parsed.pgid !== pgid || parsed.zombie || parsed.pid === listing.pid) return [];
    return [{ pid: parsed.pid, ppid: parsed.ppid, pgid, started: parsed.started, command: parsed.command, environment: "" }];
  });
  return { members, complete };
}

/**
 * The group of `entry`, a leader that has exited, read (groupMembers) and taken only when a read
 * of the leader right after it shows it still exited: otherwise its ID may have been reused
 * meanwhile, by a new leader of a new group with the same ID, so the read is not taken and counts
 * as incomplete, and `other` says when the ID names another process. A read of the leader that
 * fails is made again, up to IDENTITY_TRIES times in all, before the group read is given up.
 */
function exitedGroup(entry) {
  const read = groupMembers(entry.pid);
  let leader = identityOf(entry);
  for (let tries = 1; leader === undefined && tries < IDENTITY_TRIES; tries += 1) leader = identityOf(entry);
  return leader?.exited ? read : { members: [], complete: false, other: leader?.other === true };
}

/** Whether `entry` may still run: not when its ID names no process, a zombie or a process started at another time. */
const mayRun = (entry, states) => alive(entry.pid) && stillRunning(entry, states) !== false;

/**
 * The registry `held` (keyed by keyOf) brought up to date and returned as a list: what a listing
 * still shows (`listed`), which joins it as listed, and every process held already that may still
 * run. Each leaves only once a well-formed read shows it exited or its ID naming another start
 * (mayRun). For an exited leader whose group was read only in part (unresolvedGroup), the leader
 * is read first: while it cannot be, it stands for its group as it is; once its ID names another
 * start, the group may be a new one with the same ID, so it leaves and only what earlier reads
 * found stays; once it has exited, its group is read again, up to IDENTITY_TRIES times, until a
 * read is complete, and every process those reads find is held. An unresolved leader leaves only
 * with a complete read.
 */
function resolveHeld(held, listed = []) {
  const keys = new Set(listed.map(keyOf));
  const all = [...held.values()].filter((entry) => entry.unresolvedGroup || !keys.has(keyOf(entry)));
  const states = processStates(all.map((entry) => entry.pid));
  for (const entry of all) {
    const key = keyOf(entry);
    if (!entry.unresolvedGroup) {
      if (!mayRun(entry, states)) held.delete(key);
      continue;
    }
    const leader = identityOf(entry, states);
    if (leader?.other) held.delete(key);
    if (!leader?.exited) continue;
    let complete = false;
    for (let tries = 0; tries < IDENTITY_TRIES && !complete; tries += 1) {
      const read = exitedGroup(entry);
      for (const member of read.members) if (mayRun(member)) held.set(keyOf(member), member);
      complete = read.complete;
      // Its ID names another process now: the group may be a new one, so nothing more is read of it.
      if (read.other) {
        held.delete(key);
        break;
      }
    }
    if (complete) held.delete(key);
  }
  for (const entry of listed) if (!held.get(keyOf(entry))?.unresolvedGroup) held.set(keyOf(entry), entry);
  return [...held.values()];
}

async function waitForExit(processes, graceMs) {
  const running = () => {
    const states = processStates(processes.filter((entry) => alive(entry.pid)).map((entry) => entry.pid));
    return processes.some((entry) => mayRun(entry, states));
  };
  for (const deadline = Date.now() + graceMs; Date.now() < deadline && running();) await pause(100);
}

const sameProcesses = (a, b) => {
  const keys = new Set(a.map((entry) => `${entry.pid}:${entry.started}`));
  return keys.size === b.length && b.every((entry) => keys.has(`${entry.pid}:${entry.started}`));
};

// Rounds in a row that signal nothing while the scope still lists the same processes before the
// guard gives up on telling they are still the ones it found: a read of a start that fails once,
// under load, say, is read again.
const IDENTITY_TRIES = 3;

/**
 * Stops the given processes: SIGTERM to each (its group when it leads one), then SIGKILL to each
 * and to every group one of them led, each only once signalAll can tell it is still the process
 * listed. A process may start another as it stops, such as a wrapper's SIGTERM handler, so with
 * `find`, which lists the scope's processes again, it keeps killing whatever the scope still holds
 * until nothing is left, STOP_DEADLINE_MS has passed, or IDENTITY_TRIES rounds in a row have
 * signalled nothing and the listing still shows the same processes (`refused`). What `find` still
 * lists (`listed`), or else those of the given ones that may still run, joins `held`, the scope's
 * registry, with what signalAll held in a group, and `remaining` is what the registry still holds
 * (resolveHeld): what an earlier stop of the same scope left as well.
 */
async function stopRounds(processes, find, held = new Map()) {
  const deadline = Date.now() + STOP_DEADLINE_MS;
  // Each process given or listed is held from the start, so a read that later fails or leaves it out does not lose it.
  const register = (entries) => { for (const entry of entries) if (!held.get(keyOf(entry))?.unresolvedGroup) held.set(keyOf(entry), entry); };
  register(processes);
  // Only a process signalled is waited for: one the guard did not signal has no reason to exit now.
  await waitForExit(signalAll(processes, "SIGTERM", held), STOP_GRACE_MS);
  for (let pending = processes, idle = 0; ;) {
    // Stragglers found by listing again started while the scope was stopping, so they get no grace.
    const signalled = signalAll(pending, "SIGKILL", held);
    await waitForExit(signalled, STOP_GRACE_MS);
    const listed = (find && find()) ?? pending.filter((entry) => mayRun(entry));
    register(listed);
    idle = signalled.length === 0 && sameProcesses(listed, pending) ? idle + 1 : 0;
    if (!find || listed.length === 0 || Date.now() >= deadline || idle >= IDENTITY_TRIES) {
      return { listed, refused: idle >= IDENTITY_TRIES, remaining: resolveHeld(held, listed) };
    }
    if (idle > 0) await pause(250);
    pending = listed;
  }
}

/** Stops the given processes (stopRounds, keeping what is left in `held`) and returns those still running. */
export async function stopProcesses(processes, find, held) {
  return (await stopRounds(processes, find, held)).remaining;
}

/** The note for processes stopProcesses left running. */
const unstoppedNote = (unstopped) => `Not stopped: ${unstopped.map((entry) => entry.pid).join(", ")}. Each still ran after SIGKILL, or the guard could not tell it was still the process it had listed, or that it was still in the group of a stopped process that has exited (or, for an exited leader, could not read its group), so it did not signal it.`;

/**
 * What a process ID names now, read for that ID alone (or taken from `states`, read for several
 * at once), so that it can be told while a full listing fails and just before a signal:
 * { exited } when nothing runs as `entry` (the ID names no process, or a zombie that started when
 * `entry` did), { same, pgid } when it is still `entry`, running, and { other } when the ID now
 * names a process started at another time. Undefined when that cannot be read, or `entry` has no
 * recorded start.
 */
function identityOf(entry, states = processStates([entry.pid])) {
  if (entry.started === undefined) return undefined;
  const state = states.get(entry.pid);
  if (state === undefined) return undefined;
  if (state === null) return { exited: true };
  // The same absolute start, with no tolerance: a start even a second apart means the ID now names
  // a later process, and the one the listing found has exited. Reusing an ID within the second it
  // was freed would take macOS's whole range of IDs in that second.
  if (state.started !== entry.started) return { other: true };
  if (state.zombie) return { exited: true };
  return { same: true, pgid: state.pgid };
}

/**
 * Each process's start (as the listings record it), group and whether it is a zombie, by ID: null
 * when no process has the ID, undefined when that cannot be read or the read is not well formed
 * (parseStat, parsePsLine). macOS reads them all with one ps.
 */
function processStates(pids) {
  const states = new Map();
  if (process.platform === "linux") {
    for (const pid of pids) {
      let stat;
      try { stat = readFileSync(`/proc/${pid}/stat`, "utf8"); } catch (error) { states.set(pid, ["ENOENT", "ESRCH"].includes(error?.code) ? null : undefined); continue; }
      const parsed = parseStat(stat);
      states.set(pid, parsed?.pid === pid ? parsed : undefined);
    }
    return states;
  }
  const unique = [...new Set(pids)];
  const result = process.platform === "darwin" && unique.length > 0
    ? run("ps", ["-o", "pid=", "-o", "ppid=", "-o", "pgid=", "-o", "stat=", "-o", "lstart=", "-p", unique.join(",")], 15_000, UTC_TOOL_ENV())
    : undefined;
  // ps lists the processes that run, says nothing of the others, and exits 1 when none of them runs.
  const lines = result?.stdout.split("\n").filter((line) => line.trim()) ?? [];
  const parsed = lines.map(parsePsLine);
  // One line not well formed leaves every answer unread: the process it was for cannot be told.
  const complete = result && !result.signal && [0, 1].includes(result.status) && !result.stderr.trim() && !parsed.includes(undefined);
  const read = new Map(complete ? parsed.map((state) => [state.pid, state]) : []);
  for (const pid of unique) states.set(pid, !complete ? undefined : read.has(pid) ? read.get(pid) : null);
  return states;
}

const unverifiedLaunch = (pid) => `Could not verify the start of launched process ${pid}; its launch cannot establish ownership.`;
const malformedLaunch = "An incomplete or malformed launch record could not establish process ownership.";
const accessDenied = (error) => ["EACCES", "EPERM"].includes(error?.code);
const validStart = (start) => (Number.isSafeInteger(start) && start >= 0) || Number.isFinite(darwinStartTime(start));
const failedPublication = ({ pid, started, unverified, errorCode }) => {
  const diagnostic = `Writing a launch record failed (${errorCode ?? "unknown error"}) for process ${pid}.`;
  return unverified === true || !validStart(started) ? `${diagnostic} ${unverifiedLaunch(pid)}` : diagnostic;
};

/** Reads complete launch records belonging to this run and, when given, this file. */
export function parseLaunchRecords(text, run, file, publicationFailure = false) {
  const evidence = { records: new Map(), notes: new Set(), completed: new Set() };
  collectLaunchRecords(evidence, text, run, file, publicationFailure);
  return evidence;
}

function collectLaunchRecords({ records, notes, completed }, text, run, file, publicationFailure = false) {
  if (publicationFailure && file === undefined && !text.trim()) notes.add(malformedLaunch);
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let entry;
    try {
      entry = JSON.parse(line);
      if (typeof entry?.run !== "string" || !entry.run) throw new Error("Missing run");
      if ((run !== undefined && entry.run !== run) || (file !== undefined && entry.file !== file)) continue;
      const { pid, started, unverified } = entry;
      if (!Number.isSafeInteger(pid) || pid <= 1) throw new Error("Invalid PID");
      if (publicationFailure) notes.add(failedPublication(entry));
      if (unverified === true) {
        if (!publicationFailure) notes.add(unverifiedLaunch(pid));
      } else if (validStart(started)) records.set(keyOf(entry), { pid, started });
      else if (!(publicationFailure && started === undefined)) throw new Error("Invalid process start");
      if (typeof entry.launchId === "string" && LAUNCH_ID.test(entry.launchId)) completed.add(entry.launchId);
    } catch {
      if (file === undefined || entry?.file === file) {
        notes.add(malformedLaunch);
      }
    }
  }
}

/** An unfinished launch can fail the check but never identifies a child to signal. */
export function unresolvedLaunchNotes(intents, completed, run, file) {
  const notes = [];
  for (const [launchId, text] of intents) {
    if (completed.has(launchId)) continue;
    let entry;
    try {
      entry = JSON.parse(text);
      if (typeof entry?.run !== "string" || !entry.run) throw new Error("Missing run");
      if (entry.run !== run || (file !== undefined && entry.file !== file)) continue;
      if (!Number.isSafeInteger(entry.pid) || entry.pid <= 1 || !validStart(entry.started)) throw new Error("Invalid launcher identity");
      notes.push(`Unresolved launch from process ${entry.pid} (launch ${launchId}): no child identity was recorded. This intent cannot establish process ownership.`);
    } catch {
      if (file === undefined || entry?.file === file) notes.push(malformedLaunch);
    }
  }
  return notes;
}

/** Repair permissions on guard-owned evidence only. */
function restoreOwnerAccess(target, isDirectory) {
  try {
    const stat = lstatSync(target);
    if (stat.uid !== process.geteuid() || !(isDirectory ? stat.isDirectory() : stat.isFile())) return;
    const mode = stat.mode & 0o7777;
    const restored = mode | (isDirectory ? 0o700 : 0o600);
    if (restored !== mode) chmodSync(target, restored);
  } catch { /* the evidence read reports errors that persist */ }
}

// Opening first and checking the descriptor avoids races between validating a path and using it.
function withEvidenceFile(target, flags, use) {
  const fd = openSync(target, flags | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  try {
    const status = fstatSync(fd);
    if (!status.isFile() || status.uid !== process.geteuid()) {
      const code = status.isDirectory() ? "EISDIR" : status.isFile() ? "EACCES" : "EINVAL";
      throw Object.assign(new Error("Expected a regular file owned by the guard user"), { code });
    }
    return use(fd);
  } finally {
    closeSync(fd);
  }
}

const readEvidenceFile = (target) => withEvidenceFile(target, constants.O_RDONLY, (fd) => readFileSync(fd, "utf8"));

function reportPeerReadError(notes, target, error) {
  if (!["ENOENT", "ENOTDIR"].includes(error?.code)) {
    notes.add(`Reading peer launch records at ${target} failed (${error.code ?? "unknown error"}).`);
  }
}

/** The peer root is a lookup hint. The run record must still name the marker and a live identity. */
function peerRunIsActive(marker, entry, notes) {
  // Linux has exact environment entries. On macOS, keep spaces inside the candidate root.
  const assignments = entry.environment.split(entry.separated ? "\0" : /\s+(?=[A-Za-z_][A-Za-z0-9_]*=)/);
  const root = assignments.find((value) => value.startsWith(`${ROOT_VARIABLE}=`))?.slice(ROOT_VARIABLE.length + 1);
  if (!root || !path.isAbsolute(root) || !path.basename(root).startsWith(ROOT_PREFIX)) return false;
  const target = path.join(root, RUN_RECORD);
  try {
    const status = lstatSync(root);
    if (!status.isDirectory() || status.uid !== process.geteuid()) return false;
    const record = JSON.parse(readEvidenceFile(target));
    return record?.marker === marker && Number.isSafeInteger(record.pid) && record.pid > 1 &&
      validStart(record.started) && identityOf(record)?.same === true;
  } catch (error) {
    reportPeerReadError(notes, target, error);
    return false;
  }
}

/** Shared temp parents can hold peer launch records. Those identities suppress path-only reports. */
function siblingLaunches(root, notes) {
  const result = new Set();
  if (!root) return result;
  const parent = path.dirname(root);
  const reportReadError = (target, error) => reportPeerReadError(notes, target, error);
  let entries;
  try { entries = readdirSync(parent, { withFileTypes: true }); }
  catch (error) { reportReadError(parent, error); return result; }
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith(ROOT_PREFIX) || entry.name === path.basename(root)) continue;
    const sibling = path.join(parent, entry.name);
    const read = (target) => {
      try { return readEvidenceFile(target); }
      catch (error) { reportReadError(target, error); }
    };
    try {
      const status = lstatSync(sibling);
      if (!status.isDirectory() || status.uid !== process.geteuid()) continue;
      const { records } = readPublishedLaunches(sibling, readdirSync(sibling), read);
      for (const identity of records.keys()) result.add(identity);
    } catch (error) {
      reportReadError(sibling, error);
    }
  }
  return result;
}

function readPublishedLaunches(root, names, read, { run, file, failures = [] } = {}) {
  const evidence = { records: new Map(), notes: new Set(), completed: new Set() };
  for (const name of names.filter(isLaunchFailure)) {
    const text = read(path.join(root, name));
    if (text !== undefined) collectLaunchRecords(evidence, text, run, file, true);
  }
  for (const failure of failures) collectLaunchRecords(evidence, JSON.stringify(failure), run, file, true);
  collectLaunchRecords(evidence, read(path.join(root, LAUNCH_RECORD)) ?? "", run, file);
  return evidence;
}

/** A failed read fails the check. Keep verified records usable when another read failed. */
function launchEvidence(root, run, file) {
  const notes = new Set();
  const peerNotes = new Set();
  const read = (target, reader, isDirectory = false) => {
    for (let attempt = 1; ; attempt += 1) {
      try { return reader(target); } catch (error) {
        if (error?.code === "ENOENT") return undefined;
        evidence.hadReadFailure = true;
        if (attempt === IDENTITY_TRIES) {
          notes.add(`${LAUNCH_READ_NOTE} (${error.code ?? "unknown error"}) at ${target}: the guard could not verify all process ownership.`);
          evidence.unreadable = true;
          return undefined;
        }
        if (accessDenied(error)) {
          restoreOwnerAccess(root, true);
          if (!isDirectory) restoreOwnerAccess(target, false);
        }
      }
    }
  };
  const names = () => read(root, readdirSync, true) ?? [];
  let intentNotes = [];
  const evidence = {
    unreadable: false,
    hadReadFailure: false,
    reportNotes: (ambiguous) => [...notes, ...intentNotes, ...(ambiguous.length > 0 ? peerNotes : [])],
    scope: (ending = false) => {
      evidence.unreadable = false;
      peerNotes.clear();
      let launches;
      if (root) {
        const published = names();
        const pending = ending ? published.filter(isLaunchIntent) : [];
        const intents = new Map();
        for (const name of pending) {
          const text = read(path.join(root, name), readEvidenceFile);
          if (text !== undefined) intents.set(name.slice(LAUNCH_INTENT_PREFIX.length), text);
        }
        // An intent can disappear after a launcher writes a failure record. Refresh the names
        // in that case, then use the same final record read to complete intents and attribute PIDs.
        const stored = readPublishedLaunches(root, pending.length > 0 ? names() : published, (target) => read(target, readEvidenceFile), {
          run, file, failures: launchPublicationFailures()?.get(root),
        });
        launches = stored.records;
        for (const note of stored.notes) notes.add(note);
        intentNotes = unresolvedLaunchNotes(intents, stored.completed, run, file);
      }
      return {
        launches,
        otherLaunches: () => siblingLaunches(root, peerNotes),
        activePeer: (marker, entry) => peerRunIsActive(marker, entry, peerNotes),
        readAncestry: processStates,
      };
    },
  };
  return evidence;
}

const RECORDED_SPAWN = Symbol.for("superfunctions.testLeakGuard.recordedSpawn");
const launchPublicationFailures = () => ChildProcess.prototype[RECORDED_SPAWN];

/** Returns whether a completion record was published for the owning run to read. */
function publishLaunch(root, record, abortLaunch) {
  // A leading newline separates this record even if another writer left a partial append.
  const line = `\n${JSON.stringify(record)}\n`;
  for (let attempt = 0; ; attempt += 1) {
    try {
      withEvidenceFile(path.join(root, LAUNCH_RECORD), constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT,
        (fd) => appendFileSync(fd, line));
      return true;
    } catch (error) {
      if (attempt === 0) continue;
      const failure = { ...record, errorCode: error.code };
      const failures = launchPublicationFailures();
      if (!failures.has(root)) failures.set(root, []);
      failures.get(root).push(failure);
      try {
        const name = `${LAUNCH_FAILURE_PREFIX}${record.pid}-${newToken()}`;
        writeFileSync(path.join(root, name), JSON.stringify(failure), { flag: "wx", mode: 0o600 });
      } catch {
        abortLaunch();
        return false;
      } finally {
        try { writeSync(2, `DevFn test leak guard: ${failedPublication(failure)}\n`); } catch { /* stderr is closed */ }
      }
      return true;
    }
  }
}

function stopUnrecordedLaunch(child, detached) {
  // Still inside spawn, before libuv can reap the child and release its PID. A detached
  // spawn starts a new session and group with that PID, which can contain only its own tree.
  if (detached) {
    try { process.kill(-child.pid, "SIGKILL"); return; } catch { /* also try the child handle */ }
  }
  child.kill("SIGKILL");
}

/** Installs in each cooperating Node launcher, including Vitest workers and inherited-env subprocesses. */
export function installLaunchRecorder() {
  const prototype = ChildProcess.prototype;
  if (!SUPPORTED || prototype[RECORDED_SPAWN]) return;
  const spawn = prototype.spawn;
  const failures = new Map();
  let launcherStart = processStates([process.pid]).get(process.pid)?.started;
  // This is the common entry point of Node's async spawn, fork, exec and execFile. Node has
  // already normalized the environment here. Observe it without modifying the launch options.
  function recordedSpawn(options) {
    const root = process.env[ROOT_VARIABLE];
    const run = process.env[RUN_MARKER];
    const file = process.env[FILE_MARKER];
    const env = options.envPairs;
    if (!root || !run || (env?.includes(`${RUN_MARKER}=${run}`) && (!file || env.includes(`${FILE_MARKER}=${file}`)))) {
      return Reflect.apply(spawn, this, arguments);
    }
    const launchId = newToken();
    const intent = path.join(root, LAUNCH_INTENT_PREFIX + launchId);
    launcherStart ??= processStates([process.pid]).get(process.pid)?.started;
    // Publish a complete intent before spawning. A launcher that dies before publishing the
    // child's start leaves a diagnostic, even if the child has already detached and reparented.
    try {
      if (!validStart(launcherStart)) {
        if (!existsSync(root)) return Reflect.apply(spawn, this, arguments);
        throw new Error(`DevFn test leak guard could not verify the start of launcher ${process.pid}.`);
      }
      writeFileSync(intent + ".tmp", JSON.stringify({ run, file, pid: process.pid, started: launcherStart }), { flag: "wx", mode: 0o600 });
      renameSync(intent + ".tmp", intent);
    } catch (error) {
      if (error?.code === "ENOENT" && !existsSync(root)) return Reflect.apply(spawn, this, arguments);
      throw error;
    }
    const retire = () => {
      try { rmSync(intent, { force: true }); } catch { /* the guard will check the intent against the log */ }
    };
    let result;
    try {
      result = Reflect.apply(spawn, this, arguments);
    } catch (error) {
      if (!this.pid) retire();
      throw error;
    }
    const pid = this.pid;
    if (pid) {
      // Before this event loop can reap the child, verify it still belongs to this launcher.
      const state = processStates([pid]).get(pid);
      const isChild = state?.ppid === process.pid;
      if (isChild ? !state.zombie : state !== null || alive(pid)) {
        const identity = isChild ? { started: state.started } : { unverified: true };
        const published = publishLaunch(root, { pid, run, file, launchId, ...identity },
          () => stopUnrecordedLaunch(this, options.detached));
        // Leave the intent for the owning run to report after this launcher exits.
        if (!published) return result;
      }
    }
    retire();
    return result;
  }
  prototype.spawn = recordedSpawn;
  prototype[RECORDED_SPAWN] = failures;
  return () => {
    if (prototype.spawn === recordedSpawn) prototype.spawn = spawn;
    if (prototype[RECORDED_SPAWN] === failures) delete prototype[RECORDED_SPAWN];
  };
}

/**
 * Whether `entry`, from an earlier listing, is still that same process and running (identityOf):
 * false once it has exited or is a zombie, or when its ID now belongs to a process started at
 * another time; undefined when that cannot be read.
 */
function stillRunning(entry, states) {
  const current = identityOf(entry, states);
  return current === undefined ? undefined : current.same === true;
}

/**
 * An earlier classification checked again process by process (stillRunning). Those that have
 * exited go from both results. `remaining` keeps every other one as the listing classified it;
 * `current` moves an owned one that cannot be told, this time, to be the same process to those
 * the guard only reports (ambiguous), since the guard signals only a process it can tell is its
 * own. Each check starts from `remaining`, so one read that fails does not stop the guard from
 * stopping that process once a later read tells it is the same.
 */
function recheck(classified) {
  const remaining = {};
  const current = {};
  const unverified = [];
  for (const [kind, processes] of Object.entries(classified)) {
    remaining[kind] = [];
    current[kind] = [];
    for (const entry of processes) {
      const running = stillRunning(entry);
      if (running === false) continue;
      remaining[kind].push(entry);
      if (kind === "owned" && running !== true) unverified.push(entry);
      else current[kind].push(entry);
    }
  }
  current.ambiguous = [...(current.ambiguous ?? []), ...unverified];
  return { remaining, current };
}

/**
 * Wraps `classify`, which lists a scope's processes by kind ({ owned, ambiguous, ... }), or returns
 * undefined when they cannot be listed. Once a listing has succeeded (or `seed` gives an earlier
 * one), a failed one never reads as the processes having exited: the wrapper returns the last good
 * result instead, checked again process by process (recheck), and sets `stale` until a listing
 * succeeds again. A scope whose last result is stale fails, since a process may have appeared that
 * the guard could not see. Where the guard can list processes (SUPPORTED), one whose listings have
 * all failed sets `failed` and fails too: that is never taken for nothing running.
 */
function keepingLast(classify, seed = () => undefined) {
  let last;
  const find = () => {
    const listed = classify();
    if (listed !== undefined) {
      find.stale = false;
      find.failed = false;
      last = listed;
      return last;
    }
    last ??= seed();
    find.stale = last !== undefined;
    find.failed = SUPPORTED && !find.stale;
    if (!find.stale) return undefined;
    const { remaining, current } = recheck(last);
    last = remaining;
    return current;
  };
  find.stale = false;
  find.failed = false;
  return find;
}

const STALE_NOTE = "Listing processes failed after an earlier listing had succeeded, so the guard could not tell which processes remain: it lists those the last listing found that still run, stops only those it can tell are still the same processes, and fails.";

/**
 * Waits up to `graceMs` for the processes `find` lists, by kind ({ owned, ambiguous, ... }), to
 * exit by themselves, those the guard only reports as well as those it would stop, and returns
 * what the last listing still holds, or undefined when the processes cannot be listed.
 */
async function settle(find, graceMs, found = find()) {
  const pending = () => found && Object.values(found).some((processes) => processes.length > 0);
  for (const deadline = Date.now() + graceMs; pending() && Date.now() < deadline; found = find()) await pause(200);
  return found;
}

/**
 * Stops the owned processes in `settled`, what `classify` lists by kind, and takes what the guard
 * only reports from one listing once stopping is done, after a short while for a process the
 * stopped ones left behind to exit. An owned process that appears meanwhile is stopped as well,
 * up to EXIT_ROUNDS times. What each round leaves, held back or still running, stays in `held`, the
 * scope's registry, which the exit cleanup reads too, until a read shows it gone (resolveHeld).
 * Returns every process stopped, those still running and that listing.
 */
async function stopAndReport(classify, settled, held = new Map()) {
  const stopped = new Map();
  const find = () => { const remaining = classify()?.owned; for (const entry of remaining ?? []) stopped.set(keyOf(entry), entry); return remaining; };
  let reported = settled;
  for (let round = 0; reported?.owned.length > 0 && round < EXIT_ROUNDS; round += 1) {
    for (const entry of reported.owned) stopped.set(keyOf(entry), entry);
    const { listed, refused } = await stopRounds(reported.owned, find, held);
    reported = await settle(classify, STOP_GRACE_MS);
    // Stopping again would change nothing only once every process left was read, again and again,
    // and could not be told to be the one listed.
    if (refused && reported && sameProcesses(reported.owned, listed)) break;
  }
  const unstopped = resolveHeld(held, reported?.owned ?? []);
  for (const entry of unstopped) stopped.set(keyOf(entry), entry);
  return { owned: [...stopped.values()], unstopped, reported };
}

/**
 * Entries left in a temp folder, ignoring tool caches and the guard's own records: none when the
 * folder does not exist. A folder a test left unreadable gets its owner's permissions back and
 * is listed again. Returns undefined when it still cannot be listed, which is never read as empty.
 */
export function tempLeftovers(directory) {
  for (let tries = 0; ; tries += 1) {
    try { return readdirSync(directory).filter((name) => !isToolCache(name) && !isGuardRecord(name)).sort(); } catch (error) {
      if (error?.code === "ENOENT") return [];
      if (tries > 0 || !["EACCES", "EPERM"].includes(error?.code)) return undefined;
      try { chmodSync(directory, (statSync(directory).mode & 0o7777) | 0o700); } catch { return undefined; }
    }
  }
}
/** How a report names a temp folder that could not be listed. */
const unlisted = (directory) => `${directory}, which could not be listed, so what it holds is unknown`;

/** Removes a directory tree, first making read-only folders in it writable again. */
export function removeTree(directory) {
  try { rmSync(directory, { recursive: true, force: true, maxRetries: 3 }); return true; } catch { /* retried below */ }
  const unlock = (target) => {
    try {
      if (!lstatSync(target).isDirectory()) return;
      chmodSync(target, 0o700);
      for (const name of readdirSync(target)) unlock(path.join(target, name));
    } catch { /* gone or not ours */ }
  };
  unlock(directory);
  try { rmSync(directory, { recursive: true, force: true, maxRetries: 3 }); return true; } catch { return false; }
}

const describeProcess = (entry) => {
  const command = entry.command.length > 300 ? `${entry.command.slice(0, 300)}…` : entry.command;
  const location = [entry.pgid !== undefined && `group ${entry.pgid}`, entry.cwd && `cwd ${entry.cwd}`].filter(Boolean).join(", ");
  return `process ${entry.pid} ${location ? `(${location}): ` : ""}${command}`;
};

const describeLock = (lock) => `${lock.directory}, a machine-wide lock held by process ${lock.pid}, which ended without releasing it${lock.kept
  ? "; it was left in place, since another process holds withFileLock's takeover marker for it and may be taking it over"
  : ""}`;

const listed = (items, describe, noun) => [
  ...items.slice(0, MAX_LISTED).map((item) => `  ${describe(item)}`),
  ...(items.length > MAX_LISTED ? [`  …and ${items.length - MAX_LISTED} more ${noun}`] : []),
];

/** The report of a scope's leftovers; ambiguous processes could not be verified for signaling. */
function report(subject, processes, entries, notes, { ambiguous = [] } = {}) {
  const lines = [`DevFn test leak guard: ${subject} left these behind.`,
    ...listed(processes, describeProcess, "processes"),
    ...listed(entries, (entry) => `temp entry ${entry}`, "temp entries")];
  if (ambiguous.length > 0) {
    lines.push("The guard could not verify that these processes belonged to this scope, so it has not stopped them:", ...listed(ambiguous, describeProcess, "processes"));
  }
  lines.push(...notes);
  lines.push(`Stop every process a test starts, with its detached process group, and remove every temp directory it creates in teardown (afterEach, afterAll or finally), so failures and timeouts clean up too.${processes.length > 0 || entries.length > 0 ? " The guard has stopped and removed what it attributed to this run." : ""}`);
  return lines.join("\n");
}

function setTempDirectory(directory) {
  for (const name of TEMP_VARIABLES) process.env[name] = directory;
}

function newToken() {
  return randomBytes(8).toString("hex");
}

// Vitest forks its pool workers from the main process, and Vite may start esbuild there:
// those children inherit the run marker but are the runner's own and exit when it closes.
// Vitest retitles them "node (vitest 1)" and so on, which is what ps then shows.
const isRunnerChild = (entry) => entry.ppid === process.pid &&
  (/^node \(vitest(?: \d+)?\)/.test(entry.command) || /[\\/](?:vitest|tinypool|esbuild)[\\/]|[\\/]esbuild(?:\s|$)/.test(entry.command));

function composeContainers(roots) {
  if (process.env.DEVFN_REAL_COMPOSE !== "1") return [];
  const listing = run("docker", ["ps", "-a", "--filter", "label=com.docker.compose.project.working_dir", "--format", "{{.ID}}\t{{.Names}}\t{{.Label \"com.docker.compose.project.working_dir\"}}"], 20_000);
  if (!listing || listing.status !== 0) return [];
  return listing.stdout.split("\n").map((line) => line.split("\t")).filter(([id, , directory]) => id && directory && isUnder(directory, roots)).map(([id, name, directory]) => ({ id, name, directory }));
}

/**
 * Vitest global setup: gives the run its own temp root and marker, and returns the
 * teardown that fails the run when anything the run started is still there.
 */
export async function setup(project) {
  const startedAt = Date.now();
  // Vitest keeps a folder of its own in the original temp folder and removes it only when it closes.
  const runnerTemp = typeof project?.tmpDir === "string" ? project.tmpDir : undefined;
  const original = os.tmpdir();
  const root = mkdtempSync(path.join(original, ROOT_PREFIX));
  const rootAliases = pathAliases(root);
  const marker = `${RUN_MARKER}=${newToken()}`;
  if (SUPPORTED) {
    try {
      const started = processStates([process.pid]).get(process.pid)?.started;
      writeFileSync(path.join(root, RUN_RECORD), JSON.stringify({ pid: process.pid, started, marker }), { flag: "wx", mode: 0o600 });
    } catch (error) {
      removeTree(root);
      throw error;
    }
  }
  const previousEnv = new Map([
    ORIGINAL_TEMP_VARIABLE, RUN_MARKER, ROOT_VARIABLE, MAIN_PID_VARIABLE, FILE_MARKER, "NODE_OPTIONS", ...TEMP_VARIABLES,
  ].map((name) => [name, process.env[name]]));
  // A run nested in a guarded test keeps the outer run's original temp folder for machine-wide locks.
  process.env[ORIGINAL_TEMP_VARIABLE] ||= original;
  linkToolCaches(root, process.env[ORIGINAL_TEMP_VARIABLE]);
  const [name, value] = marker.split("=");
  process.env[name] = value;
  process.env[ROOT_VARIABLE] = root;
  process.env[MAIN_PID_VARIABLE] = String(process.pid);
  setTempDirectory(root);
  delete process.env[FILE_MARKER];
  const previousNodeOptions = process.env.NODE_OPTIONS;
  const preload = `--import=${new URL("./leak-guard-preload.mjs", import.meta.url).href}`;
  const nodeOptions = previousNodeOptions?.split(/\s+/).includes(preload)
    ? previousNodeOptions : [previousNodeOptions, preload].filter(Boolean).join(" ");
  process.env.NODE_OPTIONS = nodeOptions;
  const uninstallRecorder = installLaunchRecorder();
  // The run's root and every directory its tests registered, read again each time: tests register them as they go.
  const runDirectories = () => registeredDirectories(root);
  const roots = () => [...rootAliases, ...runDirectories().flatMap(pathAliases)];
  // The run's own pool workers and Vite's esbuild are excluded, but not what tests started from them.
  const evidence = launchEvidence(root, value);
  const listRun = (directories, excluded) => classifyProcessSnapshot(() => listProcesses(startedAt), () => ({
    marker, roots: directories, parent: process.pid, run: value, ...evidence.scope(true), excluded,
  }));
  const canRemoveRoot = (classify) =>
    !evidence.unreadable && !(evidence.hadReadFailure && (classify.failed || classify.stale));

  // Shared by the exit cleanup and the teardown. The exit cleanup stays armed until the teardown
  // has finished, so a run interrupted during the teardown (turbo cancelling a package while it
  // waits for processes to exit) still stops, removes and reports everything. `found` holds what
  // the teardown has already found, so that report names it even once it is stopped, `held` what
  // its stops left or held back (resolveHeld), and `listed` the teardown's last good classification.
  const state = { cleanedUp: false, tornDown: false, found: { processes: new Map(), entries: new Set() }, held: new Map(), listed: undefined };
  // Interrupted runs (Ctrl-C, or turbo stopping sibling tasks after a failure) never reach the
  // teardown, or never finish it, so the process exit stops what the run started and removes its
  // root synchronously.
  const onExit = () => {
    if (state.cleanedUp) return;
    state.cleanedUp = true;
    try { cleanOnExit(); } finally { release(); }
  };
  function cleanOnExit() {
    // Stopping comes before reporting, and no step may keep the next from running: turbo, for
    // one, closes the output pipe of a task it cancels, so writing the report can throw.
    const attempt = (step) => { try { return step(); } catch { return undefined; } };
    const directories = attempt(runDirectories) ?? [];
    const allRoots = [...rootAliases, ...directories.flatMap(pathAliases)];
    // The run is ending, so its own pool workers, which a hung test may keep alive, go too.
    // If a listing fails, recheck the last one that succeeded.
    // A run interrupted during its teardown starts from what the teardown last listed.
    const classify = keepingLast(() => listRun(allRoots), () => state.listed);
    let classified = { owned: [], ambiguous: [] };
    const find = () => attempt(() => {
      classified = classify() ?? classified;
      return classified.owned;
    }) ?? [];
    const owned = new Map();
    // A cancelling runner may SIGKILL this process shortly after its signal, so there is no grace.
    // SIGKILL leaves a process no time to start another, but one may have just started; the
    // listing is taken again, a bounded number of times, to stop it too.
    // Each round also reaches the group of each leader an interrupted stop holds that the run
    // owned (the teardown found it), so that a process recorded in its group that outlives it is
    // stopped through that group (signalAll), never on its own. A process the guard only read in a
    // group is reported, never a target.
    const reach = () => attempt(() => [...state.held.values()].filter((entry) => entry.pgid === entry.pid && state.found.processes.has(keyOf(entry)))) ?? [];
    for (let round = 0, pending = find(); round < EXIT_ROUNDS; round += 1) {
      for (const entry of pending) owned.set(keyOf(entry), entry);
      const targets = [...pending, ...reach().filter((entry) => !owned.has(keyOf(entry)))];
      if (targets.length === 0 && canRemoveRoot(classify)) break;
      if (targets.length > 0) {
        attempt(() => signalAll(targets, "SIGKILL", state.held));
        sleepSync(100);
      }
      if (round + 1 < EXIT_ROUNDS) pending = find();
    }
    for (const container of attempt(() => composeContainers(allRoots)) ?? []) attempt(() => run("docker", ["rm", "-f", "-v", container.id], 30_000));
    // A worker killed above may have held a machine-wide lock; this process is exiting too.
    const locks = attempt(() => removeAbandonedLocks(root, { graceMs: 1_000, ending: process.pid })) ?? [];
    // What is left is listed before it is removed, so a temp entry alone also fails the run.
    const leftovers = attempt(() => [...runLeftovers(root), ...directories.filter((directory) => existsSync(directory))]) ?? [];
    const unremoved = directories.filter((directory) => attempt(() => removeTree(directory)) !== true);
    const { ambiguous } = classified;
    const notes = classify.stale ? [STALE_NOTE] : classify.failed ? [FAILED_NOTE] : [];
    notes.push(...evidence.reportNotes(ambiguous));
    const preserveRoot = !canRemoveRoot(classify);
    if (!preserveRoot && attempt(() => removeTree(root)) !== true) unremoved.push(root);
    if (runnerTemp) attempt(() => removeTree(runnerTemp));
    // A process signalAll could not tell was still the one listed, or still in its group, was never signalled.
    // Held as well is what an interrupted teardown's stop had left or held back.
    for (const [key, entry] of owned) if (!state.held.get(key)?.unresolvedGroup) state.held.set(key, entry);
    const unstopped = attempt(() => resolveHeld(state.held)) ?? [...state.held.values()];
    const leaked = new Map(state.found.processes);
    for (const entry of [...owned.values(), ...unstopped]) if (!isRunnerChild(entry)) leaked.set(keyOf(entry), entry);
    const entries = [...new Set([...state.found.entries, ...leftovers]), ...locks.map(describeLock), ...unremoved.map((directory) => `${directory}, which could not be removed`)];
    if (preserveRoot) entries.push(`${root}, the run's temp root, retained because launch records could not be fully checked`);
    if (unstopped.length > 0) notes.push(unstoppedNote(unstopped));
    if (leaked.size === 0 && entries.length === 0 && ambiguous.length === 0 && notes.length === 0) return;
    // The run fails even when it is exiting with success, such as through process.exit(0) or
    // Vitest's exit once a teardown outlasts its teardownTimeout.
    if (!process.exitCode) process.exitCode = 1;
    // The process is exiting, so only a synchronous write reaches a piped stderr.
    attempt(() => writeSync(2, `${report("This interrupted test run", [...leaked.values()], entries, notes, { ambiguous })}\n`));
  }
  const onSignal = (signal) => {
    onExit();
    process.off(signal, onSignal);
    // Leave the exit to Vitest when it handles the signal; otherwise end the way Node would have.
    if (process.listenerCount(signal) === 0) process.kill(process.pid, signal);
  };
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"];
  // Vitest's own signal and exit listeners call process.exit(), which skips any listener after
  // them, so these go first.
  process.prependListener("exit", onExit);
  for (const signal of signals) process.prependListener(signal, onSignal);
  const release = () => {
    process.off("exit", onExit);
    for (const signal of signals) process.off(signal, onSignal);
    launchPublicationFailures()?.delete(root);
    uninstallRecorder?.();
    for (const [name, previous] of previousEnv) {
      if (name === "NODE_OPTIONS" && process.env[name] !== nodeOptions) continue;
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    }
  };

  return async function teardown() {
    if (state.tornDown) return;
    state.tornDown = true;
    try {
      // The exit cleanup has already run: the run was interrupted and the process is exiting.
      if (state.cleanedUp) return;
      await check();
    } finally {
      // Only now, whether the check passed or threw, is there nothing left for the exit cleanup to do.
      if (!state.cleanedUp) {
        state.cleanedUp = true;
        release();
      }
    }
  };

  async function check() {
    const found = (processes) => { for (const entry of processes) state.found.processes.set(keyOf(entry), entry); return processes; };
    const notes = [];
    const classify = keepingLast(() => {
      const classified = listRun(roots(), isRunnerChild);
      if (!classified) return undefined;
      found(classified.owned);
      state.listed = classified;
      return classified;
    });
    const listed = classify();
    if (!listed && !SUPPORTED) notes.push(`Processes were not checked: the guard cannot list processes on ${process.platform}.`);
    const none = { owned: [], ambiguous: [] };
    // Every process the run left, those the guard only reports too, gets the same while to exit.
    const settled = listed ? await settle(classify, RUN_GRACE_MS, listed) : none;
    // Everything stopped, including what a stopping process started, is reported.
    let { owned, unstopped, reported } = await stopAndReport(classify, settled, state.held);
    // If every store read failed, make a final attempt while the records still exist.
    // Keep the diagnostic even if the evidence becomes readable and cleanup succeeds.
    if (!canRemoveRoot(classify)) {
      const recovered = await stopAndReport(classify, classify(), state.held);
      owned = [...new Map([...owned, ...recovered.owned].map((entry) => [keyOf(entry), entry])).values()];
      ({ unstopped, reported } = recovered);
    }
    const { ambiguous } = reported ?? none;
    if (unstopped.length > 0) notes.push(unstoppedNote(unstopped));
    if (classify.stale) notes.push(STALE_NOTE);
    if (classify.failed) notes.push(FAILED_NOTE);
    const launchNotes = evidence.reportNotes(ambiguous);
    notes.push(...launchNotes);
    // Every test has finished, so a lock this run's processes still hold, this one included, is abandoned.
    const locks = removeAbandonedLocks(root, { graceMs: STOP_GRACE_MS, ending: process.pid });
    for (const lock of locks) state.found.entries.add(describeLock(lock));
    const containers = composeContainers(roots());
    for (const container of containers) run("docker", ["rm", "-f", "-v", container.id], 30_000);
    const entries = runLeftovers(root);
    // A file's own check removes the directories it registered; one still here escaped it.
    for (const directory of runDirectories()) {
      if (!existsSync(directory)) continue;
      entries.push(directory);
      if (!removeTree(directory)) notes.push(`The directory ${directory} could not be removed.`);
    }
    entries.push(...locks.map(describeLock));
    for (const container of containers) entries.push(`compose container ${container.name} (${container.id}) for ${container.directory}`);
    for (const entry of entries) state.found.entries.add(entry);
    // A root the guard cannot remove stays in the temp folder, so it fails the run like any other leftover.
    if (!canRemoveRoot(classify)) {
      entries.push(`${root}, the run's temp root, retained because launch records could not be fully checked`);
    } else if (!removeTree(root)) {
      entries.push(`${root}, the run's temp root, which could not be removed`);
    }
    if (owned.length > 0 || entries.length > 0 || unstopped.length > 0 || ambiguous.length > 0 || classify.stale || classify.failed || launchNotes.length > 0) {
      // Failing here ends Vitest's close before it removes its own folder, so remove it now.
      if (runnerTemp) removeTree(runnerTemp);
      throw new Error(report(`This test run (temp root ${root})`, owned, entries, notes, { ambiguous }));
    }
    if (notes.length > 0) process.stderr.write(`${notes.join("\n")}\n`);
  }
}

/**
 * The temp entries left in a run's root. A folder the guard made for a test file, as recorded
 * in the root, is listed by its contents; any other entry, whatever its name, is listed itself.
 */
function runLeftovers(root) {
  // Listed first, so a root a test left unreadable is readable again for its record.
  const listed = tempLeftovers(root);
  if (!listed) return [unlisted(root)];
  let folders;
  try { folders = new Set(readFileSync(path.join(root, FOLDER_RECORD), "utf8").split("\n")); } catch { folders = new Set(); }
  const isFileFolder = (entry) => { try { return folders.has(entry) && lstatSync(path.join(root, entry)).isDirectory(); } catch { return false; } };
  return listed.flatMap((entry) => {
    if (!isFileFolder(entry)) return [path.join(root, entry)];
    const folder = path.join(root, entry);
    const nested = tempLeftovers(folder);
    return nested ? nested.map((inner) => path.join(folder, inner)) : [unlisted(folder)];
  });
}

const GUARDED_DIRECTORIES = Symbol.for("superfunctions.testLeakGuard.directories");

/**
 * Adds a directory outside the temp folder, such as one under the package's node_modules, to
 * the current test file's guard: processes running from it or naming it count as the file's,
 * and the directory must be gone once the file's own hooks have run.
 */
export function guardDirectory(directory) {
  const resolved = path.resolve(directory);
  (globalThis[GUARDED_DIRECTORIES] ??= new Set()).add(resolved);
  // Recorded in the run's root as well, before the test starts anything there, so the run's own
  // check, and its cleanup when it is interrupted, cover the directory even once this worker is gone.
  const root = process.env[ROOT_VARIABLE];
  if (root) appendFileSync(path.join(root, DIRECTORY_RECORD), `${JSON.stringify(resolved)}\n`);
}

/** The directories the tests of the run with the given root registered with guardDirectory. */
function registeredDirectories(root) {
  let text;
  try { text = readFileSync(path.join(root, DIRECTORY_RECORD), "utf8"); } catch { return []; }
  const directories = new Set();
  for (const line of text.split("\n")) {
    try { if (line) directories.add(JSON.parse(line)); } catch { /* a line another worker is still writing */ }
  }
  return [...directories];
}

/**
 * Records, in the current run's root, that this process is about to take the machine-wide lock
 * at `lockPath` (shared-locks.mjs). Such a lock lives outside the run's temp root, so when the
 * process holding it is killed before it releases the lock (an interrupted run, or a worker
 * stopped at the run's end), the run's cleanup finds it here.
 */
export function recordMachineLock(lockPath) {
  const root = process.env[ROOT_VARIABLE];
  if (!root) return;
  try { appendFileSync(path.join(root, LOCK_RECORD), `${JSON.stringify({ lock: path.resolve(lockPath), pid: process.pid, at: Date.now() })}\n`); }
  catch { /* the run has ended; there is nothing left to clean up for */ }
}

/** The machine-wide locks the run's tests named: each lock with the processes that named it and when each first did. */
function recordedLocks(root) {
  let text;
  try { text = readFileSync(path.join(root, LOCK_RECORD), "utf8"); } catch { return new Map(); }
  const locks = new Map();
  for (const line of text.split("\n")) {
    let entry;
    try { entry = line ? JSON.parse(line) : undefined; } catch { continue; /* a line another worker is still writing */ }
    if (typeof entry?.lock !== "string" || !Number.isSafeInteger(entry.pid) || !Number.isFinite(entry.at)) continue;
    const namers = locks.get(entry.lock) ?? new Map();
    namers.set(entry.pid, Math.min(namers.get(entry.pid) ?? Infinity, entry.at));
    locks.set(entry.lock, namers);
  }
  return locks;
}

/**
 * The locks, and released locks not yet removed (`<lock>.released.<token>`, as withFileLock in
 * @devfn/ports leaves one when killed between moving and removing it), that a process of this run
 * holds: the owner record names a process that named that lock in this run and took it after
 * doing so. Anything else, such as a lock of another run or of a process that is still running
 * elsewhere, is not this run's.
 */
function runLocks(root) {
  const held = [];
  for (const [lock, namers] of recordedLocks(root)) {
    const parent = path.dirname(lock);
    const base = path.basename(lock);
    let names;
    try { names = readdirSync(parent); } catch { continue; }
    for (const name of names) {
      if (name !== base && !name.startsWith(`${base}.released.`)) continue;
      const directory = path.join(parent, name);
      let record;
      let owner;
      try { record = readFileSync(path.join(directory, "owner.json"), "utf8"); owner = JSON.parse(record); } catch { continue; }
      const pid = owner?.pid;
      const created = Date.parse(owner?.createdAt);
      if (!Number.isSafeInteger(pid) || !namers.has(pid) || Number.isNaN(created) || created < namers.get(pid)) continue;
      held.push({ directory, released: name !== base, pid, record });
    }
  }
  return held;
}

/** The IDs of the processes still running, without zombies, or undefined where they cannot be listed. */
function runningPids() {
  if (process.platform === "linux") {
    let names;
    try { names = readdirSync("/proc"); } catch { return undefined; }
    return new Set(names.filter((name) => /^\d+$/.test(name)).flatMap((name) => {
      try {
        const stat = readFileSync(`/proc/${name}/stat`, "utf8");
        return /^[ZX]/.test(stat.slice(stat.lastIndexOf(")") + 2)) ? [] : [Number(name)];
      } catch { return []; }
    }));
  }
  if (process.platform !== "darwin") return undefined;
  const listing = run("ps", ["-A", "-o", "pid=", "-o", "stat="]);
  if (!listing || listing.status !== 0) return undefined;
  return new Set(listing.stdout.split("\n").flatMap((line) => {
    const match = /^\s*(\d+)\s+(\S+)/.exec(line);
    return match && !match[2].startsWith("Z") ? [Number(match[1])] : [];
  }));
}

const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/**
 * withFileLock's takeover marker prefix for an owner record. @devfn/ports src/lock.ts
 * (recoverLock) is the source of truth for this format: a waiter taking over a dead holder's lock
 * links `owner.takeover.<first 32 hex digits of the record's SHA-256>.<generation>`, and links
 * generation n+1 only once the taker of n is dead, so only the newest taker of a record may be live.
 */
const takeoverPrefix = (record) => `owner.takeover.${createHash("sha256").update(record).digest("hex").slice(0, 32)}.`;

/**
 * A process's birth signature exactly as processBirthSignature (@devfn/config) reads it, so
 * withFileLock can tell a reused process ID from the process that wrote a record. Undefined
 * when it cannot be read.
 */
function birthSignature(pid) {
  if (process.platform === "linux") {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const start = stat.slice(stat.lastIndexOf(")") + 1).trim().split(/\s+/)[19];
      return start ? `linux:${start}` : undefined;
    } catch { return undefined; }
  }
  if (process.platform !== "darwin") return undefined;
  const start = run("ps", ["-o", "lstart=", "-p", String(pid)], 15_000, UTC_TOOL_ENV())?.stdout.trim();
  return start ? `darwin-utc:${start}` : undefined;
}

/**
 * Whether a takeover marker records a taker that is no longer running: its process is gone, or
 * its process ID now belongs to a process with another birth signature. One that cannot be read
 * may still be live.
 */
function takerDead(marker) {
  let owner;
  try { owner = JSON.parse(readFileSync(marker, "utf8")); } catch { return false; }
  // Only a record withFileLock itself accepts (parseOwnerRecord in @devfn/ports src/lock.ts) can show its taker dead.
  if (typeof owner !== "object" || owner === null || Array.isArray(owner) || typeof owner.token !== "string" || owner.token === "") return false;
  if (!Number.isSafeInteger(owner.pid) || owner.pid <= 0 || typeof owner.createdAt !== "string" || Number.isNaN(Date.parse(owner.createdAt))) return false;
  if (owner.birthSignature !== undefined && typeof owner.birthSignature !== "string") return false;
  const running = runningPids();
  if (running ? !running.has(owner.pid) : !alive(owner.pid)) return true;
  const current = typeof owner.birthSignature === "string" ? birthSignature(owner.pid) : undefined;
  return current !== undefined && current.split(":")[0] === owner.birthSignature.split(":")[0] && current !== owner.birthSignature;
}

let ownSignature;
const ownBirthSignature = () => (ownSignature ??= birthSignature(process.pid));

// Test-only: set to a file path, the guard writes `<path>.held` once it holds a lock's takeover
// marker and waits, up to 30 s, for `<path>` to exist, so a self-test can interleave a waiter.
const LOCK_PAUSE_VARIABLE = "SFN_TEST_LEAK_GUARD_LOCK_PAUSE";

function pauseForTest(marker) {
  const pauseFile = process.env[LOCK_PAUSE_VARIABLE];
  if (!pauseFile) return;
  writeFileSync(`${pauseFile}.held`, JSON.stringify({ pid: process.pid, marker }));
  for (const deadline = Date.now() + 30_000; !existsSync(pauseFile) && Date.now() < deadline;) sleepSync(20);
}

/**
 * Moves a dead holder's lock to `target` under withFileLock's own takeover protocol, as a waiter
 * recovering it would: it links the record's next takeover marker with an owner record of its
 * own, passing a generation only when its taker is dead, then, holding that marker, moves the
 * lock only while its owner record is still the one the guard read. No waiter can take the lock
 * over meanwhile, and the move frees its path in one step. Returns "moved", "busy" when another
 * taker may be live (the lock is left to it) or "changed" when it was released or replaced.
 */
function moveAbandonedLock({ directory, record }, target) {
  const token = `leak-guard-${newToken()}`;
  const temp = path.join(directory, `owner.${token}.tmp`);
  const snapshot = path.join(directory, `owner.snapshot.${token}`);
  const prefix = takeoverPrefix(record);
  let marker;
  try {
    // With a birth signature, as withFileLock's own record has, so that once this process is gone
    // a waiter counts the marker's taker dead even after its process ID is reused.
    writeFileSync(temp, JSON.stringify({ token, pid: process.pid, birthSignature: ownBirthSignature(), createdAt: new Date().toISOString() }), { mode: 0o600, flag: "wx" });
    for (let generation = 0; marker === undefined; generation += 1) {
      const candidate = path.join(directory, `${prefix}${generation}`);
      try { linkSync(temp, candidate); marker = candidate; }
      catch (error) {
        if (error?.code !== "EEXIST") throw error;
        if (!takerDead(candidate)) return "busy";
      }
    }
    pauseForTest(marker);
    linkSync(path.join(directory, "owner.json"), snapshot);
    if (readFileSync(snapshot, "utf8") !== record) return "changed";
    renameSync(directory, target);
    return "moved";
  } catch (error) {
    return error?.code === "ENOENT" ? "changed" : "busy";
  } finally {
    // Once moved, these files go with the lock; otherwise only the guard's own files go.
    if (!existsSync(target)) for (const file of [temp, snapshot, marker]) if (file) try { rmSync(file, { force: true }); } catch { /* left for the next taker to judge */ }
  }
}

/**
 * Removes the locks a process of this run took and died holding, once it has died: this runs
 * after the run's own processes were stopped, and waits up to `graceMs` for them to go. A lock
 * whose holder is still running, or that this run's processes never took, is left alone.
 * `ending` names a process to count as gone although it is still running, such as this one
 * when it is about to exit. Synchronous, so it can run as the process exits.
 *
 * withFileLock lets any waiter take over a dead holder's lock once it is `staleMs` old, replacing
 * its owner record in place, and excludes other takers only through its takeover markers. So the
 * guard moves a lock away only while holding such a marker itself (moveAbandonedLock). A lock
 * another live taker holds a marker for is left in place and listed as kept, so the run still
 * fails. A released copy (`<lock>.released.*`) is never taken over, so it goes as it is.
 */
function removeAbandonedLocks(root, { graceMs, ending } = {}) {
  const held = runLocks(root);
  if (held.length === 0) return [];
  let running = runningPids();
  // Without a listing, a zombie still counts as running, so nothing is removed that may be live.
  const dead = (pid) => pid === ending || (running ? !running.has(pid) : !alive(pid));
  for (const deadline = Date.now() + (graceMs ?? 0); held.some((lock) => !dead(lock.pid)) && Date.now() < deadline;) {
    sleepSync(50);
    running = runningPids();
  }
  const removed = [];
  for (const lock of runLocks(root).filter((candidate) => dead(candidate.pid))) {
    const target = lock.released ? lock.directory : `${lock.directory}.released.leak-guard-${newToken()}`;
    const outcome = lock.released ? "moved" : moveAbandonedLock(lock, target);
    if (outcome === "busy") removed.push({ ...lock, kept: true });
    if (outcome !== "moved") continue;
    removeTree(target);
    removed.push(lock);
  }
  return removed;
}

const guardedDirectories = () => [...(globalThis[GUARDED_DIRECTORIES] ?? [])];

/** The IDs of every running process, cheaply, to tell which processes a test started. */
function listPids() {
  if (process.platform === "linux") {
    try { return new Set(readdirSync("/proc").filter((name) => /^\d+$/.test(name)).map(Number)); } catch { return undefined; }
  }
  if (process.platform !== "darwin") return undefined;
  const listing = run("ps", ["-A", "-o", "pid="]);
  return listing && listing.status === 0 ? new Set(listing.stdout.split("\n").filter((line) => line.trim()).map(Number)) : undefined;
}

/**
 * Per-test-file guard, called from a Vitest setup file with that file's hooks. The file's temp
 * directories go to a folder of their own.
 *
 * When a test fails or times out, its own cleanup may not have run: a `finally` waits for the
 * stalled call. So after such a test the guard stops every process of this file that the test
 * started (with the detached group it leads) and removes the temp entries it created. A passing
 * test is left alone, since a test may share a process or folder with the next one. Tests in a
 * file are assumed to run one at a time; a concurrent test is left to the file's check.
 *
 * After the file's own hooks, the guard fails the file if any process it started is still
 * running or any temp entry remains, then stops and removes them.
 */
export function guardTestFile({ beforeEach, afterEach, afterAll }) {
  const root = process.env[ROOT_VARIABLE];
  // Without the global setup (a custom config) there is no run to attribute leftovers to.
  if (!root) return;
  const startedAt = Date.now();
  const folder = mkdtempSync(path.join(root, FILE_PREFIX));
  // Recorded at once, so the run lists this folder by its contents, and lists as itself any other entry.
  appendFileSync(path.join(root, FOLDER_RECORD), `${path.basename(folder)}\n`);
  linkToolCaches(folder, process.env[ORIGINAL_TEMP_VARIABLE]);
  const folderRoots = pathAliases(folder);
  globalThis[GUARDED_DIRECTORIES] = new Set();
  // In Vitest's forks pool this file runs in a worker process of its own, so every process the
  // worker started is the file's. In the threads pool the process is the runner's, shared with other files.
  const worker = process.env[MAIN_PID_VARIABLE] !== String(process.pid) ? process.pid : undefined;
  const marker = `${FILE_MARKER}=${newToken()}`;
  const [name, value] = marker.split("=");
  process.env[name] = value;
  setTempDirectory(folder);
  installLaunchRecorder();
  const run = process.env[RUN_MARKER];
  const evidence = launchEvidence(root, run, value);
  const scope = (ending = false) => ({
    marker, roots: [...folderRoots, ...guardedDirectories().flatMap(pathAliases)], parent: worker,
    run, file: value, ...evidence.scope(ending),
  });

  let before;
  // The file's registry (resolveHeld): what a stop after a failed test left or held back, which the
  // file's check lists even when it no longer finds it as the file's, such as a process in an exited leader's group.
  const held = new Map();
  // What a failed test's cleanup removed while it could not tell which entries the test made,
  // because the folder could not be listed before it: the file's check lists them too.
  const cleared = [];
  // Setup-file hooks are registered first: Vitest runs these before-hooks before the file's own,
  // and these after-hooks after the file's own.
  beforeEach(() => {
    const listed = tempLeftovers(folder);
    before = { at: Date.now(), pids: listPids(), entries: listed && new Set(listed) };
  });
  afterEach(async (context) => {
    // Tests that run concurrently share the snapshot, so what each started cannot be told apart.
    if (context?.task?.result?.state !== "fail" || context.task.concurrent || !before?.pids) return;
    const { at, pids, entries } = before;
    const find = () => classifyProcessSnapshot(() => listProcesses(at), scope)?.owned.filter((entry) => !pids.has(entry.pid));
    const started = find() ?? [];
    if (started.length > 0) await stopProcesses(started, find, held);
    for (const entry of tempLeftovers(folder) ?? []) {
      if (entries?.has(entry)) continue;
      removeTree(path.join(folder, entry));
      if (!entries) cleared.push(path.join(folder, entry));
    }
  }, 60_000);
  afterAll(async (suite) => {
    const classify = keepingLast(() => classifyProcessSnapshot(() => listProcesses(startedAt), () => scope(true)));
    // Ambiguous processes, which the guard only reports, get the same while to exit as owned ones.
    const settled = await settle(classify, FILE_GRACE_MS) ?? { owned: [], ambiguous: [] };
    const { owned, unstopped, reported } = await stopAndReport(classify, settled, held);
    const ambiguous = reported?.ambiguous ?? [];
    const listed = tempLeftovers(folder);
    const entries = [...cleared.splice(0), ...(listed ? listed.map((entry) => path.join(folder, entry)) : [unlisted(folder)])];
    const removed = removeTree(folder);
    for (const directory of guardedDirectories()) {
      if (!existsSync(directory)) continue;
      entries.push(directory);
      removeTree(directory);
    }
    const notes = evidence.reportNotes(ambiguous);
    if (unstopped.length > 0) notes.push(unstoppedNote(unstopped));
    if (classify.stale) notes.push(STALE_NOTE);
    if (classify.failed) notes.push(FAILED_NOTE);
    if (!removed) entries.push(`${folder}, the test file's temp folder, which could not be removed`);
    if (owned.length > 0 || entries.length > 0 || notes.length > 0 || ambiguous.length > 0) {
      // The absolute path, the same on every platform and from every working directory.
      throw new Error(report(suite?.filepath ?? "This test file", owned, entries, notes, { ambiguous }));
    }
  }, 60_000);
}
