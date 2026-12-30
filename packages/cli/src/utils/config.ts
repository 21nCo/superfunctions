import { loadConfig as loadProjectConfig } from '@superfunctions/project';

import type { SuperfunctionsConfig } from '../index.js';

export { ensureConfigPath } from '@superfunctions/project';
export const loadConfig = loadProjectConfig<SuperfunctionsConfig>;

/** Give a lint-only config the same adapter diagnostic across schema commands. */
export async function loadSchemaConfig(configPath: string): Promise<SuperfunctionsConfig | null> {
  const config = await loadConfig(configPath);
  if (config?.lint !== undefined && !config.adapter?.type
      && config.libraries === undefined && config.autoDiscover === undefined
      && config.migrationsDir === undefined && config.stores === undefined) {
    throw new Error('adapter.type is required in config');
  }
  return config;
}
