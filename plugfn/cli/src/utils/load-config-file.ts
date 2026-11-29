import { ConfigLoaderError, loadConfig } from '@clifn/core';

export interface ConfigFileOptions {
  config?: string;
  trustConfig?: boolean;
}

export const TRUSTED_CONFIG_HINT = 'To run a config module you trust, pass --config <path> --trust-config.';

const DEFAULT_CONFIG_FILES = [
  'plugfn.config.json',
  'plugfn.config.ts',
  'plugfn.config.js',
  'plugfn.config.mjs',
  'plugfn.config.cjs',
];

export async function loadConfigFile(options: ConfigFileOptions, cwd?: string) {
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
      const location = configPath ? `at ${JSON.stringify(configPath)}` : 'found in the workspace';
      throw new ConfigLoaderError(
        error.code,
        `Refusing to run executable config ${location} without explicit trust. ${TRUSTED_CONFIG_HINT}`
      );
    }
    throw error;
  }
}
