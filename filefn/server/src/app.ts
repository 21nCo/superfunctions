import type { Adapter } from '@superfunctions/db';
import type { FileFn, FileFnConfig } from './index.js';
import { getSchema } from './schema.js';

const superfunctionsAppMetadata = Symbol.for('superfunctions.app');

export interface FileFnAppConfig {
  /** Table namespace (defaults to `filefn`). */
  namespace?: string;
  /** Declare the relation and ordered indexes for the built-in related list read. */
  relatedPaging?: boolean;
}

export type FileFnServerConfig = Omit<FileFnConfig, 'database' | 'db' | 'namespace'> & {
  database: Adapter;
};

export interface FileFnApp {
  readonly config: Readonly<FileFnAppConfig>;
  getSchema(): ReturnType<typeof getSchema>;
  createServer(options: FileFnServerConfig): FileFn;
}

type FileFnDeclaration = Pick<FileFnApp, 'config' | 'getSchema'>;

export function declareFileFn(
  options: FileFnAppConfig,
  start: (options: FileFnServerConfig, declaration: FileFnDeclaration) => FileFn,
): FileFnApp {
  const config = Object.freeze({ namespace: options.namespace, relatedPaging: options.relatedPaging });
  const declaration = { config, getSchema: () => getSchema(config) };
  const app: FileFnApp = {
    ...declaration,
    createServer: (server) => start(server, declaration),
  };
  return Object.defineProperty(app, superfunctionsAppMetadata, {
    value: { libraryName: 'filefn', packageName: '@filefn/server' },
  });
}
