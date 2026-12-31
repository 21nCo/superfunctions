const assert = require("node:assert/strict");

function assertPackedDependencies(manifest) {
  for (const field of ["dependencies", "optionalDependencies"]) {
    if (manifest[field] && Object.keys(manifest[field]).length > 0) throw new Error(`catchfn declares ${field}`);
  }
  assert.deepEqual(manifest.peerDependencies, { "@watchfn/browser": "0.0.4" }, "CatchFn must declare @watchfn/browser at exactly 0.0.4 as its sole peer dependency.");
  assert.deepEqual(manifest.peerDependenciesMeta, { "@watchfn/browser": { optional: true } }, "CatchFn must mark @watchfn/browser as optional and declare no other peer metadata.");
}

module.exports = { assertPackedDependencies };
