// Fault injection in the guard self-test's generated Node fixtures.
const fs = require("node:fs");
const childProcess = require("node:child_process");
const { syncBuiltinESMExports } = require("node:module");

function intercept(module, method, onCall) {
  const original = module[method];
  module[method] = (...args) => onCall(() => original(...args), args);
  syncBuiltinESMExports();
  return () => {
    module[method] = original;
    syncBuiltinESMExports();
  };
}

function failCall(module, method, matches, error) {
  return intercept(module, method, (next, args) => {
    if (matches(...args)) throw error;
    return next();
  });
}

function interceptIdentityReads(onRead) {
  intercept(fs, "readFileSync", (next, [name]) => {
    const pid = typeof name === "string" && /^\/proc\/(\d+)\/stat$/.exec(name)?.[1];
    const error = pid && onRead([Number(pid)]);
    if (error) throw error;
    return next();
  });
  intercept(childProcess, "spawnSync", (next, [command, args]) => {
    const error = command === "ps" && args?.includes("-p") && onRead(args.at(-1).split(",").map(Number));
    return error ? { error } : next();
  });
}

function afterProcessListing(onListed) {
  const after = (module, method, matches) => {
    const restore = intercept(module, method, (next, args) => {
      const listing = next();
      if (matches(...args)) {
        restore();
        onListed();
      }
      return listing;
    });
  };
  if (process.platform === "linux") after(fs, "readdirSync", (name) => name === "/proc");
  else after(childProcess, "spawnSync", (command, args) => command === "ps" && args?.includes("-A") && args.includes("-E"));
}

module.exports = { failCall, interceptIdentityReads, afterProcessListing };
