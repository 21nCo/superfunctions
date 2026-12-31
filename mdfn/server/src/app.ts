import { createMdfnServer, getSchema, type MdfnServerConfig } from "./index.js";

export type MdfnConfig = Pick<MdfnServerConfig, "extensions" | "markdown">;
export type MdfnServerOptions = Omit<MdfnServerConfig, keyof MdfnConfig>;

/** Describes an MdFn app without opening storage or starting a server. */
export function mdfn(config: MdfnConfig = {}) {
  const app = {
    config,
    getSchema,
    createServer(options: MdfnServerOptions) {
      const server = createMdfnServer({
        extensions: config.extensions,
        markdown: config.markdown,
        database: options.database,
        authorize: (...args) => options.authorize(...args),
        resolvePrincipal: options.resolvePrincipal?.bind(options),
        basePath: options.basePath,
        createId: options.createId,
        createCollaborationGeneration: options.createCollaborationGeneration,
        now: options.now,
        maxCollaborationUpdateBytes: options.maxCollaborationUpdateBytes,
        maxCollaborationBatchBytes: options.maxCollaborationBatchBytes,
        maxCollaborationBatchUpdates: options.maxCollaborationBatchUpdates,
        maxRequestBodyBytes: options.maxRequestBodyBytes,
        maxTitleBytes: options.maxTitleBytes,
        durability: options.durability,
      });
      return Object.assign(server, { getSchema });
    },
  };
  Object.defineProperty(app, Symbol.for("superfunctions.app"), {
    value: { libraryName: "mdfn", packageName: "@mdfn/server" },
  });
  return app;
}
