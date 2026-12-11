// CI's JavaScript Test step loads this file into every Node process through NODE_OPTIONS (`--import`), so each Vitest
// run of every package also writes a JUnit XML report, whatever the package's test script runs around it. Vitest
// writes each report into test-results/vitest-junit-partial/ at the repository root, and the report moves to
// test-results/vitest-junit/ only once Vitest has written it whole and closed it, so a Vitest run that is stopped
// midway (Turbo stops the other tasks when one fails) never leaves a truncated report where the job uploads them. Both
// are ignored by Git, so the Turbo cache merge never sees them as drift; there is one report per Vitest process, and
// javascript-test-results.yml reports them to Depot.
//
// Only a Vitest CLI process is changed: its arguments gain `--reporter=default --reporter=junit
// --outputFile.junit=<file>`, plus `--reporter=github-actions` where Vitest would add that reporter itself (3.x and
// later, on GitHub Actions, when no reporter is configured), so the console output stays what it was. No package
// configures a test reporter today; a run that names one on its command line, and the Vitest subcommands that run no
// tests (bench, list, init) or only print, are left alone. Every other Node process (npm, tsc, Vitest's workers, the
// tests themselves) is untouched, and any error here leaves the arguments as they were.
//
// The report never decides the run. Vitest (1.x to 4.x) creates the report's directory, opens the file and writes it
// (by path, or line by line through the open handle) with fs.promises.mkdir, .open and .writeFile of node:fs, and an
// error in any of them would fail the run. In a Vitest process this preload changed, those calls for exactly this
// report's directory and file, or a handle opened on it (its close included), turn an error into one warning: a failed
// open hands back a handle that takes the writes and drops them. After such an error the report is never published and
// is removed when the process exits. Every other call goes through unchanged.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SKIPPED_COMMANDS = new Set(["bench", "list", "init"]);
const PRINT_ONLY_FLAGS = new Set(["-h", "--help", "-v", "--version"]);

export function vitestPackageDir(bin) {
  if (!bin) return null;
  const parts = path.resolve(bin).split(path.sep);
  const name = parts.at(-1);
  // node_modules/.bin/vitest (the npm script shim) or node_modules/vitest/vitest.mjs (the package's own bin).
  if (name === "vitest" && parts.at(-2) === ".bin" && parts.at(-3) === "node_modules") {
    return parts.slice(0, -2).concat("vitest").join(path.sep);
  }
  if (name === "vitest.mjs" && parts.at(-2) === "vitest" && parts.at(-3) === "node_modules") {
    return parts.slice(0, -1).join(path.sep);
  }
  return null;
}

export function junitArgs(args, { vitestMajor, githubActions, outputFile }) {
  if (args.some((arg) => PRINT_ONLY_FLAGS.has(arg) || arg === "--reporter" || arg.startsWith("--reporter="))) {
    return null;
  }
  const command = args.find((arg) => !arg.startsWith("-"));
  if (command && SKIPPED_COMMANDS.has(command)) return null;
  const reporters = ["--reporter=default"];
  if (githubActions && vitestMajor >= 3) reporters.push("--reporter=github-actions");
  reporters.push("--reporter=junit", `--outputFile.junit=${outputFile}`);
  return [...args, ...reporters];
}

export function reportFileName(repoRoot, cwd, pid) {
  const relative = path.relative(repoRoot, cwd).split(path.sep).filter(Boolean).join("__") || "root";
  return `${relative.replace(/[^A-Za-z0-9_.@-]/g, "_")}-${pid}.xml`;
}

function publishReport(from, to) {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.renameSync(from, to);
}

// Wraps fs.promises.mkdir, .open and .writeFile so that a failure on exactly `dir`, `file` or a handle opened on
// `file` (writes and close) is a single warning instead of an error; after one, `file` is removed at exit. When a
// handle on `file` closes with every call on it successful, `file` moves to `publishTo`.
export function guardReportWrites(
  promises,
  {
    dir,
    file,
    publishTo,
    warn = console.warn,
    atExit = (fn) => process.once("exit", fn),
    remove = (where) => fs.rmSync(where, { force: true }),
    publish = publishReport,
  },
) {
  const target = { dir: path.resolve(dir), file: path.resolve(file) };
  const handles = new WeakSet();
  const dropped = new WeakSet();
  let warned = false;
  const swallow = (error) => {
    if (warned) return;
    warned = true;
    warn(`ci-vitest-junit: the JUnit report ${target.file} was not written (${error?.message ?? error}); the run's result is unchanged`);
    atExit(() => {
      try {
        remove(target.file);
      } catch {
        // Nothing more to do: the warning already names the report.
      }
    });
  };
  const isPath = (where, expected) => typeof where === "string" && path.resolve(where) === expected;
  const { mkdir, open, writeFile } = promises;

  promises.mkdir = async function guardedMkdir(where, ...rest) {
    if (!isPath(where, target.dir)) return mkdir.call(this, where, ...rest);
    try {
      return await mkdir.call(this, where, ...rest);
    } catch (error) {
      swallow(error);
      return undefined;
    }
  };
  promises.open = async function guardedOpen(where, ...rest) {
    if (!isPath(where, target.file)) return open.call(this, where, ...rest);
    try {
      const handle = await open.call(this, where, ...rest);
      handles.add(handle);
      const close = handle.close;
      handle.close = async function guardedClose(...args) {
        try {
          const closed = await close.apply(this, args);
          if (!warned && publishTo !== undefined) publish(target.file, path.resolve(publishTo));
          return closed;
        } catch (error) {
          swallow(error);
          return undefined;
        }
      };
      return handle;
    } catch (error) {
      swallow(error);
      const placeholder = { close: async () => {} };
      dropped.add(placeholder);
      return placeholder;
    }
  };
  promises.writeFile = async function guardedWriteFile(where, ...rest) {
    const ours = isPath(where, target.file) || (where !== null && typeof where === "object" && handles.has(where));
    if (where !== null && typeof where === "object" && dropped.has(where)) return undefined;
    if (!ours) return writeFile.call(this, where, ...rest);
    try {
      return await writeFile.call(this, where, ...rest);
    } catch (error) {
      swallow(error);
      return undefined;
    }
  };
}

function apply() {
  const vitestDir = vitestPackageDir(process.argv[1]);
  if (!vitestDir) return;
  const { version } = JSON.parse(fs.readFileSync(path.join(vitestDir, "package.json"), "utf8"));
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const name = reportFileName(repoRoot, process.cwd(), process.pid);
  const stagingDir = path.join(repoRoot, "test-results", "vitest-junit-partial");
  const outputFile = path.join(stagingDir, name);
  const args = junitArgs(process.argv.slice(2), {
    vitestMajor: Number.parseInt(version, 10),
    githubActions: process.env.GITHUB_ACTIONS === "true",
    outputFile,
  });
  if (!args) return;
  guardReportWrites(fs.promises, {
    dir: stagingDir,
    file: outputFile,
    publishTo: path.join(repoRoot, "test-results", "vitest-junit", name),
  });
  process.argv.splice(2, process.argv.length - 2, ...args);
}

try {
  apply();
} catch (error) {
  console.warn(`ci-vitest-junit: no JUnit report for this Vitest run: ${error?.message ?? error}`);
}
