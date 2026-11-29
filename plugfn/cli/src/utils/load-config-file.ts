import { ConfigLoaderError, loadConfig } from '@clifn/core';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

export interface ConfigFileOptions {
  config?: string;
  trustConfig?: boolean;
}

export const TRUSTED_CONFIG_HINT = 'To run a config module you trust, pass --config <path> --trust-config.';

const EXECUTABLE_CONFIG_FILES = [
  'plugfn.config.ts',
  'plugfn.config.js',
  'plugfn.config.mjs',
  'plugfn.config.cjs',
];

const DEFAULT_CONFIG_FILES = ['plugfn.config.json', ...EXECUTABLE_CONFIG_FILES];

export async function loadConfigFile(options: ConfigFileOptions, cwd = process.cwd()) {
  const { config: configPath, trustConfig } = options;
  try {
    return await loadConfig<unknown>({
      cwd,
      configPath,
      candidates: DEFAULT_CONFIG_FILES,
      exportNames: ['plug'],
      policy: 'data-only',
      trustExecutableConfig: trustConfig === true,
    });
  } catch (error) {
    if (error instanceof ConfigLoaderError && error.code === 'CLIFN_CONFIG_UNTRUSTED') {
      // CliFn decides trust. Look up the discovered filename only to report the refusal.
      const blockedPath = configPath || EXECUTABLE_CONFIG_FILES.find((name) => existsSync(resolve(cwd, name)));
      const location = blockedPath ? `at ${JSON.stringify(blockedPath)}` : 'found in the workspace';
      throw new ConfigLoaderError(
        error.code,
        `Refusing to run executable config ${location} without explicit trust. ${TRUSTED_CONFIG_HINT}`
      );
    }
    throw error;
  }
}
