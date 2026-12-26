import { loadConfig as loadProjectConfig } from '@superfunctions/project';

import type { SuperfunctionsConfig } from '../index.js';

export { ensureConfigPath } from '@superfunctions/project';
export const loadConfig = loadProjectConfig<SuperfunctionsConfig>;
