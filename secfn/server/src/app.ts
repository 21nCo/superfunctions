import {
  createSecurityScanner,
  createStaticKeyProvider,
  getSchema,
  getSecFnSchema,
  SecFnConfigError,
  type KeyProvider,
  type SecurityScanner,
} from "@secfn/core";
import { wrapWithSchema, type Adapter } from "@superfunctions/db";
import { AccessService } from "./access.js";
import { AuditService } from "./audit.js";
import { SecFnRateLimiter } from "./rate-limit.js";
import { createSecFnRouter } from "./router.js";
import type { SecFnRequestContext, SecFnServerConfig, SecFnServerOptions } from "./types.js";
import { VaultService } from "./vault.js";

const superfunctionsAppMetadata = Symbol.for("superfunctions.app");

export interface SecFnApp {
  getSchema(): ReturnType<typeof getSchema>;
  createServer<TContext extends SecFnRequestContext = SecFnRequestContext>(
    options: SecFnServerOptions<TContext>,
  ): SecFnServer<TContext>;
}

export interface SecFnServer<TContext extends SecFnRequestContext = SecFnRequestContext> {
  router: ReturnType<typeof createSecFnRouter<TContext>>;
  vault: VaultService;
  access: AccessService;
  rateLimit: SecFnRateLimiter;
  audit: AuditService;
  scanner: SecurityScanner;
  /** Returns the list of tables. The declaration's getSchema() includes the schema version. */
  getSchema(): ReturnType<typeof getSecFnSchema>;
}

/** Declares SecFn's schema without a database, network access, or keys. */
export function secfn(): SecFnApp {
  const app: SecFnApp = {
    getSchema,
    createServer: (options) => createServer(options),
  };
  Object.defineProperty(app, superfunctionsAppMetadata, {
    value: { libraryName: "secfn", packageName: "@secfn/server" },
  });
  return app;
}

export function createServer<TContext extends SecFnRequestContext>(
  config: Omit<SecFnServerConfig<TContext>, "db"> & { database?: Adapter; db?: Adapter },
  allowLegacyDb = false,
): SecFnServer<TContext> {
  const { database, db: legacyDb } = config;
  if (database !== undefined && legacyDb !== undefined && database !== legacyDb) {
    throw new SecFnConfigError("SecFn server options database and db must refer to the same adapter");
  }
  const adapter = database ?? (allowLegacyDb ? legacyDb : undefined);
  if (!adapter) {
    throw new SecFnConfigError("SecFn server requires database");
  }
  const db = wrapWithSchema(adapter, getSecFnSchema());
  const resolvedConfig = { ...config, db };
  const keyProvider = resolveKeyProvider(config);
  const audit = new AuditService({
    db,
    logger: config.logger,
    sink: config.auditSink,
  });
  const access = new AccessService(db);
  const vault = new VaultService(db, keyProvider, audit);
  const rateLimit = new SecFnRateLimiter(config.rateLimit, audit);
  const scanner = createSecurityScanner();
  const router = createSecFnRouter(resolvedConfig, {
    vault,
    audit,
    access,
    rateLimit,
  });

  return {
    router,
    vault,
    access,
    rateLimit,
    audit,
    scanner,
    getSchema: getSecFnSchema,
  };
}

function resolveKeyProvider<TContext extends SecFnRequestContext>(
  config: Pick<SecFnServerConfig<TContext>, "keyProvider" | "encryption">,
): KeyProvider {
  if (config.keyProvider) return config.keyProvider;
  if (config.encryption?.masterKey) {
    return createStaticKeyProvider(
      config.encryption.masterKey,
      config.encryption.keyId ?? "default",
    );
  }
  throw new SecFnConfigError("SecFn server requires keyProvider or encryption.masterKey");
}
