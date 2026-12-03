// Loaded only by guarded tests and their Node children. Tag the actual launch so
// an explicit or filtered environment cannot drop the test's ownership markers.
const childProcess = require("node:child_process");
const { syncBuiltinESMExports } = require("node:module");

const RUN_MARKER = "SFN_TEST_LEAK_GUARD_RUN";
const FILE_MARKER = "SFN_TEST_LEAK_GUARD_FILE";
const preload = `--require=${JSON.stringify(__filename)}`;
const environmentKey = process.platform === "win32" ? (key) => key.toUpperCase() : (key) => key;
let installed = false;
let unmarked = false;

function withoutProcessMarkers(launch) {
  const previous = unmarked;
  unmarked = true;
  try { return launch(); } finally { unmarked = previous; }
}

function markedEnvironment(entries) {
  const nodeOptions = String(entries.find(([key]) => environmentKey(key) === "NODE_OPTIONS")?.[1] ?? "");
  const markers = {
    [RUN_MARKER]: process.env[RUN_MARKER],
    [FILE_MARKER]: process.env[FILE_MARKER],
    NODE_OPTIONS: nodeOptions.includes(preload) ? nodeOptions : [nodeOptions, preload].filter(Boolean).join(" "),
  };
  return [...entries.filter(([key]) => !Object.hasOwn(markers, environmentKey(key))), ...Object.entries(markers)];
}

function markOptions(options) {
  if (unmarked || !process.env[RUN_MARKER]) return options;
  if (options != null && typeof options !== "object") return options;
  const env = options?.env ?? process.env;
  const entries = [];
  // Match Node's enumeration, which includes inherited environment entries.
  for (const key in env) entries.push([key, env[key]]);
  return { ...options, env: Object.fromEntries(markedEnvironment(entries)) };
}

function installProcessMarkers() {
  if (installed) return;
  installed = true;
  // Node's async spawn, exec, execFile and fork converge here, after normalizing
  // the environment to envPairs. Keep the original validation and launch behavior.
  const spawn = childProcess.ChildProcess.prototype.spawn;
  childProcess.ChildProcess.prototype.spawn = function (options) {
    const pairs = options?.envPairs;
    if (unmarked || !process.env[RUN_MARKER] || !Array.isArray(pairs)) return spawn.call(this, options);
    const marked = markedEnvironment(pairs.map((pair) => {
      const separator = pair.indexOf("=", 1); // Windows may start a drive-specific key with '='.
      return [pair.slice(0, separator), pair.slice(separator + 1)];
    }));
    const envPairs = marked.filter(([, value]) => value !== undefined).map(([key, value]) => `${key}=${value}`);
    return spawn.call(this, { ...options, envPairs });
  };

  for (const name of ["spawnSync", "execFileSync", "execSync"]) {
    const launch = childProcess[name];
    childProcess[name] = function (command, args, options) {
      if (name === "execSync") return launch.call(this, command, markOptions(args));
      if (args == null || Array.isArray(args)) return launch.call(this, command, args, markOptions(options));
      return launch.call(this, command, markOptions(args), options);
    };
  }
  syncBuiltinESMExports();
}

if (process.env[RUN_MARKER]) installProcessMarkers();

module.exports = { installProcessMarkers, withoutProcessMarkers, RUN_MARKER, FILE_MARKER };
