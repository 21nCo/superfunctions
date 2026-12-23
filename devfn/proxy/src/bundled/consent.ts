import { execFile, spawn } from "node:child_process";
import { X509Certificate, randomUUID } from "node:crypto";
import { constants, readFileSync } from "node:fs";
import { access, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline/promises";

import { defaultStateDir, effectiveProxySettings, FORWARD_TARGET_PORT, installedForwardTarget, isPortAvailable, parsePersistedProxyRoutes, probeForward, requestedProxySettings, withFileLock, type ProxySettings } from "@devfn/ports";

import { describeProtocolMismatch, unsupportedProxy } from "./compat.js";
import { privilegedPlan, renderInstallScript } from "./forward-443.js";
import { CADDY_VERSION, caddyPinFor, caddyRoot, findCaddy, hasProvisionedCaddy, provisionCaddy, provisionedCaddyPath, recordMayBind, type CaddyPin } from "./provision.js";

/** How a user turns plain names on later. */
export const SETUP_COMMAND = "npx @devfn/cli setup";
/** How a macOS user installs the port 443 forward again, whether or not it can be checked. */
export const FORWARD_COMMAND = "npx @devfn/cli forward-443 install";
const CA_NICKNAME = "DevFn local CA";
const CA_PLACEHOLDER = "(the certificate of the local certificate authority, created before this step runs)";

/** Linux trust stores: where a certificate is added, and the command that rebuilds the store. */
const TRUST_STORES = [
  { directory: "/usr/local/share/ca-certificates", update: ["update-ca-certificates"] },
  { directory: "/etc/pki/ca-trust/source/anchors", update: ["update-ca-trust", "extract"] },
  { directory: "/etc/ca-certificates/trust-source/anchors", update: ["update-ca-trust", "extract"] },
];

/** What setup needs from the machine. Tests replace it, so none of them runs sudo or changes a trust store. */
export interface SetupSystem {
  platform: NodeJS.Platform;
  arch: string;
  uid: number | undefined;
  /** Whether a person can answer a prompt here. */
  tty: boolean;
  /** Absolute path of a system tool, from PATH or the system directories. */
  find(command: string): Promise<string | undefined>;
  /** Run a command quietly. */
  capture(argv: readonly string[]): Promise<{ status: number | null; stdout: string }>;
  /** Run a command that may ask the user something; its output goes to stderr. */
  run(argv: readonly string[]): Promise<number | null>;
  /** A yes or no; undefined when the user gave neither. */
  ask(question: string, signal?: AbortSignal): Promise<boolean | undefined>;
  /** macOS: whether DevFn's Caddy answers for a name it serves through port 443. */
  answersOn443(host: string): Promise<boolean>;
  /** Tell the user about something that does not stop the setup. */
  warn(message: string): void;
  /** Linux: the lowest port an unprivileged program may bind. */
  unprivilegedPortStart(): number;
  trustStores: ReadonlyArray<{ directory: string; update: readonly string[] }>;
  releaseUrl?: string;
  pin?: CaddyPin;
}

async function ask(question: string, signal?: AbortSignal): Promise<boolean | undefined> {
  const lines = createInterface({ input: process.stdin, output: process.stderr });
  const closed = new AbortController();
  lines.once("close", () => closed.abort());
  // The prompt takes Ctrl-C from the terminal; it still means what it means everywhere else.
  lines.once("SIGINT", () => { lines.close(); process.kill(process.pid, "SIGINT"); });
  try {
    for (;;) {
      const answer = (await lines.question(question, { signal: signal ? AbortSignal.any([signal, closed.signal]) : closed.signal })).trim().toLowerCase();
      if (answer === "y" || answer === "yes") return true;
      if (answer === "n" || answer === "no") return false;
    }
  } catch { return undefined; } // Cancelled, or the terminal closed.
  finally { lines.close(); }
}

function defaultSystem(env: NodeJS.ProcessEnv): SetupSystem {
  return {
    platform: process.platform,
    arch: process.arch,
    uid: process.getuid?.(),
    tty: process.stdin.isTTY === true && process.stderr.isTTY === true,
    async find(command) {
      for (const directory of [...(env.PATH ?? "").split(path.delimiter), "/usr/sbin", "/usr/bin", "/sbin", "/bin"]) {
        const file = path.join(directory, command);
        if (path.isAbsolute(directory) && await access(file, constants.X_OK).then(() => true, () => false)) return file;
      }
      return undefined;
    },
    capture: async ([command, ...args]) => await new Promise((resolve) => {
      execFile(command!, args, { env, timeout: 30_000 }, (error, stdout) => resolve({ status: error ? typeof error.code === "number" ? error.code : null : 0, stdout }));
    }),
    run: async ([command, ...args]) => await new Promise((resolve) => {
      const child = spawn(command!, args, { env, stdio: ["inherit", 2, "inherit"] });
      child.once("error", () => resolve(null));
      child.once("exit", (status) => resolve(status));
    }),
    ask,
    answersOn443: async (host) => (await probeForward("127.0.0.1", host, { handshakeOnly: true })).ok,
    warn: (message) => { process.stderr.write(`${message}\n`); },
    unprivilegedPortStart() {
      try { return Number(readFileSync("/proc/sys/net/ipv4/ip_unprivileged_port_start", "utf8")); } catch { return 1024; }
    },
    trustStores: TRUST_STORES,
  };
}

export type SetupStepId = "caddy" | "forward" | "bind" | "trust";

export interface SetupStep {
  id: SetupStepId;
  what: string;
  why: string;
  /** The part of the one administrator step this needs. */
  script?: string;
  /** Commands run as the user. */
  commands?: string[][];
}

export interface SetupPlan {
  /** What is still missing; empty when plain names work. */
  steps: SetupStep[];
  /** Everything run with administrator rights, in one `sudo` call. */
  script?: string;
  /** Why this machine cannot be set up. */
  unavailable?: string;
}

export interface SetupOptions {
  /** The app asking, a validated `.localhost` label; omitted for `devfn setup`. */
  app?: string;
  /** Whether the app lets DevFn ask its user. Without a terminal DevFn never asks. */
  interactive?: boolean;
  env?: NodeJS.ProcessEnv;
  stateDir?: string;
  signal?: AbortSignal;
  /** Ask although an earlier answer or failure is recorded (`devfn setup`). */
  again?: boolean;
  system?: Partial<SetupSystem>;
}

export type PlainNames = { ready: true } | { ready: false; reason: string };

interface Context { env: NodeJS.ProcessEnv; stateDir: string; system: SetupSystem }

const context = (options: SetupOptions): Context => {
  const env = options.env ?? process.env;
  return { env, stateDir: path.resolve(options.stateDir ?? defaultStateDir(env)), system: { ...defaultSystem(env), ...options.system } };
};
const home = (env: NodeJS.ProcessEnv): string => env.HOME || homedir();
const quote = (value: string): string => `'${value.replaceAll("'", `'\\''`)}'`;
const messageOf = (error: unknown): string => error instanceof Error ? error.message : String(error);

/** The root certificate of the CA Caddy creates for this user; its private key stays beside it, readable by the user only. */
function rootCertificatePath({ env, system }: Context): string {
  const data = env.XDG_DATA_HOME ? path.join(env.XDG_DATA_HOME, "caddy")
    : system.platform === "darwin" ? path.join(home(env), "Library", "Application Support", "Caddy") : path.join(home(env), ".local", "share", "caddy");
  return path.join(data, "pki", "authorities", "local", "root.crt");
}

/** The CA certificate re-encoded, so nothing but one certificate can reach a trust store or a script; undefined when there is none. */
async function rootCertificate(setup: Context): Promise<string | undefined> {
  let certificate: X509Certificate;
  try { certificate = new X509Certificate(await readFile(rootCertificatePath(setup))); } catch { return undefined; }
  return certificate.ca && certificate.checkIssued(certificate) ? certificate.toString() : undefined;
}

const samePem = (left: string, right: string): boolean => {
  try { return new X509Certificate(left).fingerprint256 === new X509Certificate(right).fingerprint256; } catch { return false; }
};

/** Has Caddy create its CA, without starting it or touching a trust store: checking a site with local TLS provisions it. */
async function createRootCertificate(setup: Context): Promise<void> {
  if (await rootCertificate(setup)) return;
  const caddy = await systemCaddy(setup);
  const directory = await mkdtemp(path.join(tmpdir(), "devfn-setup-"));
  try {
    const file = path.join(directory, "Caddyfile");
    await writeFile(file, "{\n  admin off\n  skip_install_trust\n}\nhttps://setup.localhost:8443 {\n  tls internal\n  respond 204\n}\n");
    if (caddy) await setup.system.capture([caddy, "validate", "--adapter", "caddyfile", "--config", file]);
  } finally { await rm(directory, { recursive: true, force: true }); }
  if (!await rootCertificate(setup)) throw new Error("Caddy did not create its local certificate authority");
}

const pinFor = ({ system }: Context): CaddyPin | undefined => system.pin ?? caddyPinFor(system.platform, system.arch);
const systemCaddy = async (setup: Context): Promise<string | undefined> => await findCaddy(setup.env, setup.system.platform, pinFor(setup));

const isNssDatabase = async (directory: string): Promise<boolean> => await stat(path.join(directory, "cert9.db")).then(() => true, () => false);

/** Chrome's certificate databases: `~/.pki/nssdb`, and where newer versions keep it unless that one exists. */
async function chromeDatabases(env: NodeJS.ProcessEnv): Promise<string[]> {
  const legacy = path.join(home(env), ".pki", "nssdb");
  const found: string[] = [];
  for (const directory of [legacy, path.join(env.XDG_DATA_HOME || path.join(home(env), ".local", "share"), "pki", "nssdb")]) {
    if (await isNssDatabase(directory)) found.push(directory);
  }
  return found.length ? found : [legacy];
}

/** Firefox profiles that exist now. They are set up too, but a profile created later does not undo the setup. */
async function firefoxDatabases(env: NodeJS.ProcessEnv): Promise<string[]> {
  const found: string[] = [];
  for (const root of [path.join(home(env), ".mozilla", "firefox"), path.join(home(env), "snap", "firefox", "common", ".mozilla", "firefox")]) {
    for (const name of await readdir(root).catch(() => [] as string[])) {
      if (await isNssDatabase(path.join(root, name))) found.push(path.join(root, name));
    }
  }
  return found;
}

async function nssHolds({ system }: Context, certutil: string, database: string, pem: string): Promise<boolean> {
  const listed = await system.capture([certutil, "-L", "-d", `sql:${database}`, "-n", CA_NICKNAME, "-a"]);
  return listed.status === 0 && samePem(listed.stdout, pem);
}

const addToNss = (certutil: string, database: string, certificate: string): string[] =>
  [certutil, "-A", "-d", `sql:${database}`, "-n", CA_NICKNAME, "-t", "C,,", "-i", certificate];

const caddyStep = ({ env }: Context, why: string): SetupStep => ({ id: "caddy", what: `Download Caddy ${CADDY_VERSION}, verified, into ${path.dirname(provisionedCaddyPath(env))}`, why });

/**
 * Whether an installed forward fails to reach DevFn's Caddy: the rule file stays when the packet filter was reset or
 * the forward never loaded. Only a name that Caddy serves now can show it.
 */
async function forwardIsBroken({ stateDir, system }: Context, running: boolean): Promise<boolean> {
  if (!running) return false;
  const text = await readFile(path.join(stateDir, "proxy-routes.json"), "utf8").catch(() => undefined);
  const served = text === undefined ? undefined : parsePersistedProxyRoutes(JSON.parse(text)).find((route) => route.tls !== "off" && route.exposure !== "public"); // Public ones have a listener of their own.
  return served !== undefined && !await system.answersOn443(served.hostname);
}

async function planMac(setup: Context, { httpsPort }: ProxySettings, running: boolean): Promise<SetupPlan> {
  const { env, system } = setup;
  const steps: SetupStep[] = [];
  if (!await systemCaddy(setup)) {
    if (!pinFor(setup)) return { steps, unavailable: `Caddy was not found, and DevFn has no download of it for ${system.arch}` };
    steps.push(caddyStep(setup, "it is the local proxy that serves the name"));
  }
  const target = installedForwardTarget({ env, platform: system.platform });
  if ((target !== FORWARD_TARGET_PORT && target !== httpsPort) || await forwardIsBroken(setup, running)) {
    steps.push({
      id: "forward",
      what: `Forward port 443 of this computer's loopback address to DevFn's port ${FORWARD_TARGET_PORT}, now and after each restart (devfn forward-443 undo removes it)`,
      why: "macOS lets only administrators use port 443, which is what leaves the port out of the address",
      script: renderInstallScript({ targetPort: FORWARD_TARGET_PORT, ipv6: await isPortAvailable(0, "tcp", "::1") }),
    });
  }
  const certificate = rootCertificatePath(setup);
  const security = "/usr/bin/security";
  if (!await rootCertificate(setup) || (await system.capture([security, "verify-cert", "-c", certificate, "-p", "ssl", "-l", "-L"])).status !== 0) {
    steps.push({
      id: "trust",
      what: "Trust the certificate authority that DevFn's Caddy keeps on this computer, for websites only, in your login keychain",
      why: "browsers then open the name over https without a warning",
      commands: [[security, "add-trusted-cert", "-r", "trustRoot", "-p", "ssl", "-k", path.join(home(env), "Library", "Keychains", "login.keychain-db"), certificate]],
    });
  }
  return { steps, ...(steps.some((step) => step.script) ? { script: steps.find((step) => step.script)!.script! } : {}) };
}

async function planLinux(setup: Context, { httpPort, httpsPort }: ProxySettings): Promise<SetupPlan> {
  const { env, system } = setup;
  const steps: SetupStep[] = [];
  if (httpsPort !== 443) return { steps, unavailable: `DevFn's proxy is set to HTTPS port ${httpsPort}, so its addresses need a port` };
  const pin = pinFor(setup);
  const caddy = await systemCaddy(setup);
  const getcap = await system.find("getcap");
  const mayBind = system.unprivilegedPortStart() <= Math.min(httpPort, httpsPort) || (caddy !== undefined && getcap !== undefined && /cap_net_bind_service[^\s=+]*[=+](?=[ip]*e)(?=[ie]*p)/.test((await system.capture([getcap, caddy])).stdout));
  // Only DevFn's own copy is ever given the capability, never a Caddy the system installed.
  if (!caddy || (!mayBind && !await hasProvisionedCaddy(env, pin))) {
    if (!pin) return { steps, unavailable: `DevFn has no Caddy download for ${system.arch}` };
    steps.push(caddyStep(setup, "it is the local proxy that serves the name"));
  }
  if (!mayBind) {
    if (!pin || !getcap || !await system.find("setcap")) return { steps: [], unavailable: "setcap and getcap were not found (they come with libcap)" };
    steps.push({
      id: "bind",
      what: "Let DevFn's own copy of Caddy use ports 80 and 443",
      why: "Linux lets only administrators use them, and port 443 is what leaves the port out of the address",
      script: `caddy=${quote(provisionedCaddyPath(env))}
[ "$(sha256sum "$caddy" | cut -d ' ' -f 1)" = ${pin.binarySha256} ] || { echo "DevFn's Caddy is not the expected one; nothing was changed." >&2; exit 1; }
setcap cap_net_bind_service=+ep "$caddy"
`,
    });
  }
  const pem = await rootCertificate(setup);
  let store: SetupSystem["trustStores"][number] | undefined;
  for (const candidate of system.trustStores) {
    if (await stat(candidate.directory).then((item) => item.isDirectory(), () => false) && await system.find(candidate.update[0]!)) { store = candidate; break; }
  }
  const certutil = await system.find("certutil");
  if (!store) return { steps: [], unavailable: "this Linux has no certificate store DevFn knows" };
  if (!certutil) return { steps: [], unavailable: "certutil was not found, which browsers need to trust the name (install libnss3-tools or nss-tools)" };
  const file = path.join(store.directory, `devfn-local-ca-${system.uid ?? "user"}.crt`); // Each user has a CA of their own.
  const inStore = pem !== undefined && samePem(await readFile(file, "utf8").catch(() => ""), pem);
  const chrome = await chromeDatabases(env);
  const inChrome = pem !== undefined && (await Promise.all(chrome.map(async (database) => await nssHolds(setup, certutil, database, pem)))).every(Boolean);
  if (!inStore || !inChrome) {
    const databases = [...chrome, ...await firefoxDatabases(env)];
    steps.push({
      id: "trust",
      what: "Trust the certificate authority that DevFn's Caddy keeps on this computer, in the system store and in your browsers",
      why: "browsers then open the name over https without a warning",
      // The file is what shows this step as done, so it stays only once the store was rebuilt with it.
      ...(inStore ? {} : { script: `trap 'rm -f ${file}' EXIT
trap 'exit 1' INT TERM HUP
cat > ${quote(file)} <<'DEVFN_CA_EOF'
${(pem ?? CA_PLACEHOLDER).trimEnd()}
DEVFN_CA_EOF
chmod 0644 ${quote(file)}
${store.update.join(" ")}
trap - EXIT
` }),
      commands: databases.map((database) => addToNss(certutil, database, rootCertificatePath(setup))),
    });
  }
  const scripts = steps.flatMap((step) => step.script ?? []);
  return { steps, ...(scripts.length ? { script: `set -eu\nPATH=/usr/sbin:/usr/bin:/sbin:/bin\numask 022\n${scripts.join("")}` } : {}) };
}

/** What plain names still need on this machine. Reads only: nothing is downloaded, asked or changed. */
export async function planSetup(options: SetupOptions = {}): Promise<SetupPlan> {
  return await planFor(context(options));
}

async function planFor(setup: Context): Promise<SetupPlan> {
  const { env, stateDir, system } = setup;
  if (system.platform !== "darwin" && system.platform !== "linux") return { steps: [], unavailable: `DevFn does not support ${system.platform === "win32" ? "Windows" : system.platform} yet` };
  const mismatch = await unsupportedProxy(stateDir);
  if (mismatch) return { steps: [], unavailable: describeProtocolMismatch(mismatch).replace(/\.$/, "") };
  const effective = await effectiveProxySettings(stateDir, env);
  const settings = effective.running ? effective.settings : requestedProxySettings(env, system.platform);
  const plan = system.platform === "darwin" ? await planMac(setup, settings, effective.running) : await planLinux(setup, settings);
  if (plan.steps.length && system.uid === 0) return { steps: [], unavailable: "setup runs as your normal user, not as root" };
  return plan;
}

type SetupRecord = { version: 1; answer: "accepted" | "declined"; state?: "started" | "completed" | "failed"; reason?: string; updatedAt: string };

const recordPath = (env: NodeJS.ProcessEnv): string => path.join(path.dirname(caddyRoot(env)), "setup.json");

async function readRecord(env: NodeJS.ProcessEnv): Promise<SetupRecord | undefined> {
  try {
    const record = JSON.parse(await readFile(recordPath(env), "utf8")) as SetupRecord;
    return record?.version === 1 && (record.answer === "accepted" || record.answer === "declined") ? record : undefined;
  } catch { return undefined; }
}

async function writeRecord(env: NodeJS.ProcessEnv, record: Omit<SetupRecord, "version" | "updatedAt">): Promise<void> {
  const file = recordPath(env);
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify({ version: 1, ...record, updatedAt: new Date().toISOString() })}\n`, { mode: 0o600, flag: "wx" });
    await rename(temporary, file);
  } finally { await rm(temporary, { force: true }).catch(() => undefined); }
}

function describePlan(plan: SetupPlan, app: string | undefined): string {
  return [
    `${app ?? "An app"} can open on https://${app ?? "<app>"}.localhost, without a port. That needs this setup once on this computer:`,
    ...plan.steps.map((step, index) => `  ${index + 1}. ${step.what}: ${step.why}.`),
    ...(plan.script ? ["sudo asks for your password once, for the steps that need administrator rights."] : []),
    "Without it, apps open on an address with a port.",
    "Set this up now? (y/n) ",
  ].join("\n");
}

/** Every step is safe to repeat and only what is missing runs, so an interrupted setup continues where it stopped. */
async function runSetup(setup: Context, plan: SetupPlan, signal: AbortSignal | undefined): Promise<void> {
  const { env, system } = setup;
  if (plan.steps.some((step) => step.id === "caddy")) {
    await provisionCaddy({ env, platform: system.platform, arch: system.arch, ...(signal ? { signal } : {}), ...(system.releaseUrl ? { releaseUrl: system.releaseUrl } : {}), ...(system.pin ? { pin: system.pin } : {}) });
  }
  if (plan.steps.some((step) => step.id === "trust")) await createRootCertificate(setup);
  // The Linux trust step carries the certificate, which may only exist now.
  const { script, steps } = await planFor(setup);
  if ((script && !plan.script) || steps.some((step) => !plan.steps.some((agreed) => agreed.id === step.id))) throw new Error("this computer changed meanwhile, and setup now needs a step you were not shown");
  signal?.throwIfAborted();
  if (script && await system.run(privilegedPlan(script).argv) !== 0) throw new Error("the administrator step did not finish");
  if (steps.some((step) => step.id === "bind")) await recordMayBind(provisionedCaddyPath(env));
  signal?.throwIfAborted();
  const trust = steps.find((step) => step.id === "trust");
  if (!trust?.commands) return;
  if (system.platform === "darwin") {
    if (await system.run(trust.commands[0]!) !== 0) throw new Error("the certificate authority was not trusted");
    return;
  }
  const pem = (await rootCertificate(setup))!;
  const certutil = trust.commands[0]![0]!;
  const chrome = await chromeDatabases(env);
  for (const target of [...chrome, ...await firefoxDatabases(env)]) {
    if (await nssHolds(setup, certutil, target, pem)) continue;
    if (!await isNssDatabase(target)) {
      await mkdir(target, { recursive: true, mode: 0o700 });
      await system.capture([certutil, "-N", "-d", `sql:${target}`, "--empty-password"]);
    }
    await system.capture([certutil, "-D", "-d", `sql:${target}`, "-n", CA_NICKNAME]); // An older CA under this name.
    await system.capture(addToNss(certutil, target, rootCertificatePath(setup)));
    if (!chrome.includes(target) && !await nssHolds(setup, certutil, target, pem)) system.warn(`The certificate could not be added to the Firefox profile ${target}; that Firefox shows a warning for these names.`);
  }
}

/**
 * Whether apps on this machine can open on `https://<name>.localhost` without a port, asking the user once for the
 * setup that needs. Never throws: whatever goes wrong is the reason of the fallback, so it cannot keep an app from
 * starting.
 */
export async function ensureSetup(options: SetupOptions = {}): Promise<PlainNames> {
  const setup = context(options);
  const { env, system } = setup;
  const no = (reason: string, retry = true, end = "."): PlainNames => ({ ready: false, reason: `${reason}${end}${retry ? ` To use a plain name, run: ${SETUP_COMMAND}` : ""}` });
  try {
    const decided = async (): Promise<{ result: PlainNames } | { plan: SetupPlan }> => {
      const plan = await planFor(setup);
      if (plan.unavailable) return { result: no(`Plain names are not available: ${plan.unavailable}`, false) };
      if (!plan.steps.length) return { result: { ready: true } };
      const record = options.again ? undefined : await readRecord(env);
      if (record?.answer === "declined") return { result: no("Plain names are turned off") };
      if (record?.state === "failed") return { result: no(`The setup of plain names failed earlier${record.reason ? `: ${record.reason}` : ""}`) };
      if (record?.state === "completed") {
        // Setup can only see a forward that is not loaded while the proxy runs; this command always repairs it.
        const forward = system.platform === "darwin" && plan.steps.length === 1 && plan.steps[0]!.id === "forward";
        return { result: forward ? no(`Port 443 does not reach DevFn's proxy. To set the forward up again, run: ${FORWARD_COMMAND}`, false, "") : no("Part of the setup of plain names is missing again") };
      }
      if (options.again && !system.tty) return { result: no("Setup asks before it changes anything, so run it in a terminal", false) };
      if (!options.interactive || !system.tty) return { result: no("Plain names are not set up on this computer") };
      return { plan };
    };
    const first = await decided();
    if ("result" in first) return first.result;
    await mkdir(path.dirname(recordPath(env)), { recursive: true, mode: 0o755 });
    let asked = false;
    try {
      return await withFileLock(path.join(path.dirname(recordPath(env)), "setup.lock"), async () => {
        asked = true;
        const current = await decided(); // Another app may have asked meanwhile.
        if ("result" in current) return current.result;
        const answer = await system.ask(describePlan(current.plan, options.app), options.signal);
        if (answer === undefined) return no("The setup of plain names was not answered");
        if (!answer) { await writeRecord(env, { answer: "declined" }); return no("Plain names are turned off"); }
        await writeRecord(env, { answer: "accepted", state: "started" });
        try {
          await runSetup(setup, current.plan, options.signal);
          const left = await planFor(setup);
          if (left.unavailable || left.steps.length) throw new Error(left.unavailable ?? `still missing after setup: ${left.steps.map((step) => step.id).join(", ")}`);
        } catch (error) {
          if (options.signal?.aborted) return no("The setup of plain names was cancelled"); // Stays started, so it is asked again.
          const reason = messageOf(error).replace(/\.$/, "");
          await writeRecord(env, { answer: "accepted", state: "failed", reason });
          return no(`The setup of plain names failed: ${reason}`);
        }
        await writeRecord(env, { answer: "accepted", state: "completed" });
        return { ready: true };
      }, { busyTimeoutMs: 1_000, ...(options.signal ? { signal: options.signal } : {}) });
    } catch (error) {
      if (asked) throw error;
      return no("Another app is setting up plain names", false);
    }
  } catch (error) { return no(`Plain names are not available: ${messageOf(error).replace(/\.$/, "")}`); }
}
