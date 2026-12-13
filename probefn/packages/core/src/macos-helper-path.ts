import { existsSync } from 'node:fs';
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

/**
 * Picks the packaged helper binary for this machine's architecture. A path in `override` (or `PROBEFN_MACOS_HELPER`)
 * wins, so a locally built helper can be used. Throws `E_CONFIG_INVALID` when the override does not exist, on another
 * platform, for an architecture the package does not ship, or when the packaged binary is missing.
 */
export function resolveMacosHelperPath(options: ResolveMacosHelperOptions = {}): string {
  const override = options.override ?? process.env.PROBEFN_MACOS_HELPER;
  if (override) {
    const file = path.resolve(override);
    if (!(options.fileExists ?? existsSync)(file)) {
      throw createProbefnError({ code: 'E_CONFIG_INVALID', message: `PROBEFN_MACOS_HELPER points at ${file}, which does not exist.`, retryable: false });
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
  const exists = options.fileExists ?? existsSync;
  const roots = options.packageRoot ? [options.packageRoot] : workspaceRoots(options.moduleRoot ?? defaultPackageRoot());
  const candidates = roots.map(root => path.join(root, 'macos-helper', arch, HELPER_NAME));
  const file = candidates.find(candidate => exists(candidate));
  if (!file) {
    throw createProbefnError({ code: 'E_CONFIG_INVALID', message: `The macOS helper for ${arch} is missing (looked in ${candidates.join(', ')}). Set PROBEFN_MACOS_HELPER to a locally built probefn-macos-helper.`, retryable: false });
  }
  return file;
}
