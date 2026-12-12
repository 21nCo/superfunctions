// Where the packaged macOS helper binaries live, and which one a process runs. The layout is shared by the build
// script, the CI job and the adapter's resolver (packages/core/src/macos-helper-path.ts); resolve.test.mjs keeps the
// adapter and this file in step.
import path from 'node:path';

export const HELPER_NAME = 'probefn-macos-helper';

/** Node's `process.arch` name for each architecture the package ships, and the name Swift and lipo use for it. */
export const ARCHITECTURES = Object.freeze({
  arm64: { swift: 'arm64', lipo: 'arm64' },
  x64: { swift: 'x86_64', lipo: 'x86_64' },
});

/** Path of a helper binary below a package root: `macos-helper/<process.arch>/probefn-macos-helper`. */
export function helperRelativePath(arch) {
  if (!Object.hasOwn(ARCHITECTURES, arch)) {
    throw new Error(`no macOS helper is packaged for architecture '${arch}' (expected ${Object.keys(ARCHITECTURES).join(' or ')})`);
  }
  return path.posix.join('macos-helper', arch, HELPER_NAME);
}

/** The binary for `arch` below `packageRoot`; throws for an architecture the package does not ship. */
export function resolveHelper(packageRoot, arch = process.arch) {
  return path.join(packageRoot, ...helperRelativePath(arch).split('/'));
}
