import { createMdfnServer, getSchema, type MdfnServerConfig } from "./index.js";

export type MdfnConfig = Pick<MdfnServerConfig, "extensions" | "markdown">;
export type MdfnServerOptions = Omit<MdfnServerConfig, keyof MdfnConfig>;

/** Describes an MdFn app without opening storage or starting a server. */
export function mdfn(config: MdfnConfig = {}) {
  const app = {
    config,
    getSchema,
    createServer(options: MdfnServerOptions) {
      const { extensions, markdown } = config;
      const server = createMdfnServer({ ...options, extensions, markdown });
      return Object.assign(server, { getSchema });
    },
  };
  Object.defineProperty(app, Symbol.for("superfunctions.app"), {
    value: { libraryName: "mdfn", packageName: "@mdfn/server" },
  });
  return app;
}
