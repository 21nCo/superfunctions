import { ConfigLoaderError, loadConfig } from '@clifn/core/config-loader';

export interface ConfigFileOptions {
  config?: string;
  trustConfig?: boolean;
}

const DEFAULT_CONFIG_FILES = [
  'plugfn.config.json',
  'plugfn.config.ts',
  'plugfn.config.js',
  'plugfn.config.mjs',
  'plugfn.config.cjs',
];

export async function loadConfigFile(options: ConfigFileOptions, cwd?: string) {
  try {
    return await loadConfig<unknown>({
      cwd,
      configPath: options.config,
      candidates: DEFAULT_CONFIG_FILES,
      exportNames: ['plug'],
      policy: 'data-only',
      trustExecutableConfig: options.trustConfig === true,
    });
  } catch (error) {
    if (error instanceof ConfigLoaderError && error.code === 'CLIFN_CONFIG_UNTRUSTED') {
      throw new ConfigLoaderError(
        error.code,
        `${error.message} To run a config you trust, use --config <path> --trust-config.`
      );
    }
    throw error;
  }
}
