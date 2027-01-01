import type { Adapter, TableSchema } from '@superfunctions/db';
import { createCatchFnRouter, type CatchFnRouterConfig } from './router.js';
import { DEFAULT_REPORT_TABLE, getCatchFnSchema } from './schema.js';
import { CatchFnService, type CatchFnServiceConfig } from './service.js';

export * from './router.js';
export { getCatchFnSchema } from './schema.js';
export * from './service.js';
export * from './types.js';

export interface CatchFnServerConfig extends CatchFnServiceConfig {
  http: CatchFnRouterConfig;
}

export type CatchFnStartOptions = Omit<CatchFnServerConfig, 'db' | 'tableName'> & { database: Adapter };

export function catchfn({ tableName }: Pick<CatchFnServiceConfig, 'tableName'> = {}) {
  const modelName = tableName || DEFAULT_REPORT_TABLE;
  const app = {
    getSchema(): { version: number; schemas: TableSchema[] } {
      return { version: 1, schemas: Object.values(getCatchFnSchema(modelName)) };
    },
    createServer({ database, ...options }: CatchFnStartOptions) {
      return createCatchFnServer({ ...options, db: database, tableName: modelName });
    },
  };
  Object.defineProperty(app, Symbol.for('superfunctions.app'), {
    value: { libraryName: 'catchfn', packageName: '@catchfn/server' },
  });
  return app;
}

export function createCatchFnServer(config: CatchFnServerConfig) {
  const service = new CatchFnService(config);
  const router = createCatchFnRouter(service, config.http);

  return {
    service,
    router,
  };
}
