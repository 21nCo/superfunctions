import { plugFn as startPlugFn, type PlugFn } from './core/plug-fn.js';
import { getSchema } from './schema.js';
import type { PlugFnConfig } from './types/config.js';

const superfunctionsAppMetadata = Symbol.for('superfunctions.app');

export interface PlugFnApp {
  getSchema(): ReturnType<typeof getSchema>;
  createServer(options: PlugFnConfig): PlugFn;
}

/**
 * Starts a PlugFn server in one step.
 * @deprecated Use `plugfn().createServer(config)` to describe and start PlugFn separately.
 */
export const plugFn = startPlugFn;

/**
 * Describes PlugFn for schema generation without starting the server.
 * Call `createServer()` with the options previously passed to `plugFn()`.
 */
export function plugfn(): PlugFnApp {
  const app: PlugFnApp = {
    getSchema: () => getSchema(),
    createServer: startPlugFn,
  };
  Object.defineProperty(app, superfunctionsAppMetadata, {
    value: {
      libraryName: 'plugfn',
      packageName: '@plugfn/core',
    },
  });
  return app;
}
