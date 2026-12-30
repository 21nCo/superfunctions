import { createMdfnServer, getSchema, type MdfnServerConfig } from "./index.js";

export type MdfnConfig = Pick<MdfnServerConfig, "extensions" | "markdown">;
export type MdfnServerOptions = Omit<MdfnServerConfig, keyof MdfnConfig>;

/** Describes an MdFn app without opening storage or starting a server. */
export function mdfn(config: MdfnConfig = {}) {
  const app = {
    config,
    getSchema,
    createServer(options: MdfnServerOptions) {
      // Inherit from options instead of copying them: a class instance keeps its methods on the prototype.
      const runtime: MdfnServerConfig = Object.create(options, {
        extensions: { value: config.extensions },
        markdown: { value: config.markdown },
        authorize: { value: (...args: Parameters<MdfnServerOptions["authorize"]>) => options.authorize(...args) },
        resolvePrincipal: { value: options.resolvePrincipal?.bind(options) },
      });
      const server = createMdfnServer(runtime);
      return Object.assign(server, { getSchema });
    },
  };
  Object.defineProperty(app, Symbol.for("superfunctions.app"), {
    value: { libraryName: "mdfn", packageName: "@mdfn/server" },
  });
  return app;
}
