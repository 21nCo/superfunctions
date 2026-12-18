import type { McpFnServerOptions } from "./server.js";

const optionalServerOptions = {
  context: true,
  toolVisibility: true,
  clientProfiles: true,
  pageSize: true,
  onError: true,
  exposeErrors: true,
  maxResourceSubscriptions: true,
  additionalCapabilities: true,
  taskStore: true,
  taskMessageQueue: true,
  defaultTaskPollInterval: true,
  maxTaskQueueSize: true,
  enforceStrictCapabilities: true,
  protocolVersions: true,
  transports: true,
  capabilities: true,
  clientRequirements: true,
  extensions: true,
} satisfies Record<Exclude<keyof McpFnServerOptions<unknown>, "info" | "registry">, true>;
const optionalServerOptionKeys = Object.keys(optionalServerOptions) as Array<keyof typeof optionalServerOptions>;

/** Read host options consistently across declarations and HTTP children. */
export function readMcpFnServerOptions<TContext>(
  input: Omit<McpFnServerOptions<TContext>, "info" | "registry">,
): Omit<McpFnServerOptions<TContext>, "info" | "registry"> {
  const snapshot: Omit<McpFnServerOptions<TContext>, "info" | "registry"> = {};
  function copyOption<K extends (typeof optionalServerOptionKeys)[number]>(key: K): void {
    const value = input[key];
    if (value !== undefined) snapshot[key] = value;
  }
  optionalServerOptionKeys.forEach(copyOption);
  return snapshot;
}
