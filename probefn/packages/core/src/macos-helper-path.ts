import { accessSync, constants, existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createProbefnError } from '@probefn/contracts/errors';

const HELPER_NAME = 'probefn-macos-helper';

/** The architectures the package ships a helper for, by Node's `process.arch` name. */
const SHIPPED_ARCHITECTURES = ['arm64', 'x64'] as const;

export interface ResolveMacosHelperOptions {
  /** Directory that holds `macos-helper/<arch>/probefn-macos-helper`. Default: the package root this module ships in. */
  packageRoot?: string;
  /** The root this module runs from; only a test sets it. */
  moduleRoot?: string;
  arch?: string;
  platform?: string;
  /** Overrides the lookup, as `PROBEFN_MACOS_HELPER` does. */
  override?: string;
  /** Decides alone whether a helper file is usable, without reading the disk; only a test sets it. */
  fileExists?: (file: string) => boolean;
}

/** Package root of the built bundle (`<root>/dist/bin.js`) or of the source tree's `packages/core/src` (no packaged binaries there). */
function defaultPackageRoot(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
}

/**
 * The package root, then `probefn/bare` (where `build.sh` stages the binaries) only when running from the source tree
 * (`probefn/packages/core`). An installed or bundled package looks inside itself and nowhere else.
 */
function workspaceRoots(root: string): string[] {
  const fromSource = path.basename(root) === 'core' && path.basename(path.dirname(root)) === 'packages';
  return fromSource ? [root, path.resolve(root, '..', '..', 'bare')] : [root];
}

/** A regular file the current user may execute, following symbolic links. Any error while looking counts as not usable. */
function isExecutableFile(file: string): boolean {
  try {
    if (!statSync(file).isFile()) return false;
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Picks the packaged helper binary for this machine's architecture. A path in `override` (or `PROBEFN_MACOS_HELPER`)
 * wins, so a locally built helper can be used. Throws `E_CONFIG_INVALID` when the override does not exist or is not
 * an executable file, on another platform, for an architecture the package does not ship, or when no packaged binary
 * is an executable file.
 */
export function resolveMacosHelperPath(options: ResolveMacosHelperOptions = {}): string {
  const isUsable = options.fileExists ?? isExecutableFile;
  const override = options.override ?? process.env.PROBEFN_MACOS_HELPER;
  if (override) {
    const file = path.resolve(override);
    if (!isUsable(file)) {
      const reason = !options.fileExists && existsSync(file) ? 'is not an executable file' : 'does not exist';
      throw createProbefnError({ code: 'E_CONFIG_INVALID', message: `PROBEFN_MACOS_HELPER points at ${file}, which ${reason}.`, retryable: false });
    }
    return file;
  }
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  if (platform !== 'darwin') {
    throw createProbefnError({ code: 'E_CONFIG_INVALID', message: `The macOS helper runs only on macOS (this is ${platform}).`, retryable: false });
  }
  if (!(SHIPPED_ARCHITECTURES as readonly string[]).includes(arch)) {
    throw createProbefnError({ code: 'E_CONFIG_INVALID', message: `No macOS helper is packaged for architecture '${arch}' (expected ${SHIPPED_ARCHITECTURES.join(' or ')}).`, retryable: false });
  }
  const roots = options.packageRoot ? [options.packageRoot] : workspaceRoots(options.moduleRoot ?? defaultPackageRoot());
  const candidates = roots.map(root => path.join(root, 'macos-helper', arch, HELPER_NAME));
  const file = candidates.find(candidate => isUsable(candidate));
  if (!file) {
    throw createProbefnError({ code: 'E_CONFIG_INVALID', message: `The macOS helper for ${arch} is missing or not an executable file (looked in ${candidates.join(', ')}). Set PROBEFN_MACOS_HELPER to a locally built probefn-macos-helper.`, retryable: false });
  }
  return file;
}
