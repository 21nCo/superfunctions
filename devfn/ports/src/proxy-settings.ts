import { forwardTargetPortFor } from "./forward.js";

/**
 * Machine-level ports of DevFn's own Caddy: its admin endpoint and its HTTP and
 * HTTPS listeners. One Caddy serves every repository of the user, so the
 * settings come from the user's environment, never from a repository manifest.
 */
export interface ProxySettings { adminPort: number; httpPort: number; httpsPort: number }

export const ADMIN_PORT_ENV = "DEVFN_PROXY_ADMIN_PORT";
export const HTTP_PORT_ENV = "DEVFN_PROXY_HTTP_PORT";
export const HTTPS_PORT_ENV = "DEVFN_PROXY_HTTPS_PORT";
/** Loopback HTTPS listener of public tunnel origin routes; fixed, and never shared with a proxy setting. */
export const FIXED_PUBLIC_ORIGIN_PORT = 8444;

export class ProxySettingsError extends Error {
  public constructor(public readonly code: "DEVFN_PROXY_SETTINGS_INVALID" | "DEVFN_PROXY_SETTINGS_CONFLICT", message: string, public readonly details?: Record<string, unknown>) {
    super(message);
    this.name = "ProxySettingsError";
  }
}

export function defaultProxySettings(platform: NodeJS.Platform = process.platform): ProxySettings {
  return platform === "darwin" ? { adminPort: 2019, httpPort: 8080, httpsPort: 8443 } : { adminPort: 2019, httpPort: 80, httpsPort: 443 };
}

function readPort(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  if (!/^[0-9]{1,5}$/.test(raw.trim()) || Number(raw) < 1 || Number(raw) > 65535) {
    throw new ProxySettingsError("DEVFN_PROXY_SETTINGS_INVALID", `${name} must be an integer between 1 and 65535.`, { setting: name });
  }
  return Number(raw.trim());
}

/** The settings this invocation asks for: the environment, then the platform defaults. */
export function requestedProxySettings(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): ProxySettings {
  const defaults = defaultProxySettings(platform);
  const settings = { adminPort: readPort(env, ADMIN_PORT_ENV, defaults.adminPort), httpPort: readPort(env, HTTP_PORT_ENV, defaults.httpPort), httpsPort: readPort(env, HTTPS_PORT_ENV, defaults.httpsPort) };
  const forwardPort = forwardTargetPortFor(platform);
  const values = [settings.adminPort, settings.httpPort, settings.httpsPort, FIXED_PUBLIC_ORIGIN_PORT, ...(forwardPort === undefined ? [] : [forwardPort])];
  if (new Set(values).size !== values.length) {
    throw new ProxySettingsError("DEVFN_PROXY_SETTINGS_INVALID", `The proxy admin, HTTP and HTTPS ports must differ from each other and from the public origin port ${FIXED_PUBLIC_ORIGIN_PORT}${forwardPort === undefined ? "" : ` and the port 443 forward target port ${forwardPort}`}.`, { ...settings });
  }
  return settings;
}

/** Strict parse of the settings a proxy owner record carries; undefined when absent. */
export function parseRecordedProxySettings(value: unknown): ProxySettings | undefined {
  if (value === undefined) return undefined;
  const ports = value as Partial<Record<keyof ProxySettings, unknown>> | null;
  const valid = (port: unknown): port is number => Number.isInteger(port) && (port as number) >= 1 && (port as number) <= 65535;
  if (!ports || typeof ports !== "object" || !valid(ports.adminPort) || !valid(ports.httpPort) || !valid(ports.httpsPort)) throw new Error("Invalid proxy owner record.");
  return { adminPort: ports.adminPort, httpPort: ports.httpPort, httpsPort: ports.httpsPort };
}

export const sameProxySettings = (a: ProxySettings, b: ProxySettings): boolean => a.adminPort === b.adminPort && a.httpPort === b.httpPort && a.httpsPort === b.httpsPort;

/** Names the recorded and requested ports; thrown only by operations that would start or reconfigure DevFn's Caddy. */
export function proxySettingsConflict(recorded: ProxySettings, requested: ProxySettings, pid?: number): ProxySettingsError {
  const text = (settings: ProxySettings) => `admin ${settings.adminPort}, HTTP ${settings.httpPort}, HTTPS ${settings.httpsPort}`;
  return new ProxySettingsError("DEVFN_PROXY_SETTINGS_CONFLICT",
    `DevFn's running Caddy uses ${text(recorded)}, but this invocation requests ${text(requested)}. Stop DevFn's Caddy${pid === undefined ? "" : ` (pid ${pid})`} once no runtime uses it (removing the last route keeps it running) before changing ${ADMIN_PORT_ENV}, ${HTTP_PORT_ENV} or ${HTTPS_PORT_ENV}, or unset them to match.`,
    { recorded: { ...recorded }, requested: { ...requested } });
}
