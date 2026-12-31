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
        // Keep option reads in the same order as the one-step server setup.
        get extensions() { return config.extensions; },
        get markdown() { return config.markdown; },
        get database() { return options.database; },
        authorize: (...args) => options.authorize(...args),
        get resolvePrincipal() { return options.resolvePrincipal?.bind(options); },
        get basePath() { return options.basePath; },
        get createId() { return options.createId; },
        get createCollaborationGeneration() { return options.createCollaborationGeneration; },
        get now() { return options.now; },
        get maxCollaborationUpdateBytes() { return options.maxCollaborationUpdateBytes; },
        get maxCollaborationBatchBytes() { return options.maxCollaborationBatchBytes; },
        get maxCollaborationBatchUpdates() { return options.maxCollaborationBatchUpdates; },
        get maxRequestBodyBytes() { return options.maxRequestBodyBytes; },
        get maxTitleBytes() { return options.maxTitleBytes; },
        get durability() { return options.durability; },
      });
      return Object.assign(server, { getSchema });
    },
  };
  Object.defineProperty(app, Symbol.for("superfunctions.app"), {
    value: { libraryName: "mdfn", packageName: "@mdfn/server" },
  });
  return app;
}
