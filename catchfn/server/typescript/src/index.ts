import type { Adapter, FieldSchema, TableSchema } from '@superfunctions/db';
import { CatchFnService, DEFAULT_REPORT_TABLE, type CatchFnServiceConfig } from './service.js';
import { createCatchFnRouter } from './router.js';
import type { BugReportEvent } from './types.js';

export { CatchFnService, type CatchFnServiceConfig } from './service.js';
export * from './router.js';
export * from './types.js';

export interface CatchFnServerConfig extends CatchFnServiceConfig {
  // Add any server-specific config here
}

export function catchfn({ tableName }: Pick<CatchFnServiceConfig, 'tableName'> = {}) {
  const modelName = tableName || DEFAULT_REPORT_TABLE;
  const app = {
    getSchema(): { version: number; schemas: TableSchema[] } {
      const epochMilliseconds = {
        type: 'datetime',
        required: true,
        dateValueType: 'epoch-ms',
        dateStorageType: 'epoch-ms-bigint',
      } as const;
      const fields = {
        id: { type: 'string', required: true },
        timestamp: epochMilliseconds,
        title: { type: 'string', required: true },
        description: { type: 'string' },
        severity: { type: 'string', required: true },
        tags: { type: 'json' },
        breadcrumbs: { type: 'json' },
        consoleLogs: { type: 'json' },
        networkRequests: { type: 'json' },
        deviceInfo: { type: 'json' },
        user: { type: 'json' },
        environment: { type: 'string' },
        release: { type: 'string' },
        attachments: { type: 'json' },
        integration: { type: 'json' },
        metadata: { type: 'json' },
        receivedAt: { ...epochMilliseconds },
      } satisfies Record<keyof BugReportEvent | 'receivedAt', FieldSchema>;
      return { version: 1, schemas: [{ modelName, fields }] };
    },
    createServer({ database }: { database: Adapter }) {
      return createCatchFnServer({ db: database, tableName: modelName });
    },
  };
  Object.defineProperty(app, Symbol.for('superfunctions.app'), {
    value: { libraryName: 'catchfn', packageName: '@catchfn/server' },
  });
  return app;
}

export function createCatchFnServer(config: CatchFnServerConfig) {
  const service = new CatchFnService(config);
  const router = createCatchFnRouter(service);

  return {
    service,
    router,
  };
}
