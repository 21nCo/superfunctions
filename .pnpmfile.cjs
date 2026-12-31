// Vitest 4 lists vite both as a dependency and as a peer. pnpm prefers the peer, so a package that also
// uses vite 5 would hand vite 5 to Vitest 4, which does not support it. Without the peer entry
// Vitest keeps its own vite, as it did under npm.
module.exports = {
  hooks: {
    readPackage(manifest) {
      if (manifest.name === "vitest" && manifest.version.startsWith("4.")) {
        delete manifest.peerDependencies?.vite;
      }
      return manifest;
    },
  },
};
