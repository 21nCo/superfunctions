import { readFileSync } from "node:fs";

/** Where `devfn forward-443 install` writes its packet-filter anchor (macOS). */
export const FORWARD_ANCHOR_FILE = "/etc/pf.anchors/com.superfunctions.devfn";
/** Overrides the anchor file location, on any platform, for tests and unusual installs. */
export const FORWARD_ANCHOR_FILE_ENV = "DEVFN_FORWARD_ANCHOR_FILE";

/**
 * The dedicated loopback HTTPS listener that only the port 443 forward targets (macOS). DevFn's Caddy serves the
 * same local sites on it as on its own HTTPS port, so nothing ever needs to connect to it directly, and a direct
 * connection to the HTTPS port stays untouched by any packet-filter rule.
 */
export const FORWARD_TARGET_PORT = 8445;

/** The forward target listener DevFn's Caddy binds on this platform: the dedicated port on macOS, none elsewhere. */
export function forwardTargetPortFor(platform: NodeJS.Platform = process.platform): number | undefined {
  return platform === "darwin" ? FORWARD_TARGET_PORT : undefined;
}

export interface ForwardDetection {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  read?: (file: string) => string;
}

/**
 * The loopback port that the installed `forward-443` anchor redirects port 443 to, or undefined when no
 * forward is installed. This reads the world-readable anchor file only; it never runs pfctl, so it says the
 * forward is installed, not that pf currently enforces it.
 */
export function installedForwardTarget(options: ForwardDetection = {}): number | undefined {
  const override = (options.env ?? process.env)[FORWARD_ANCHOR_FILE_ENV];
  // The forward exists only on macOS, unless a test or an unusual install names the anchor file explicitly.
  if (!override && (options.platform ?? process.platform) !== "darwin") return undefined;
  const file = override || FORWARD_ANCHOR_FILE;
  let text: string;
  try { text = (options.read ?? ((path) => readFileSync(path, "utf8")))(file); }
  catch { return undefined; }
  for (const line of text.split("\n")) {
    const match = /^rdr on lo0 inet proto tcp from any to 127\.0\.0\.1 port 443 -> 127\.0\.0\.1 port ([0-9]{1,5})\s*$/.exec(line.trim());
    if (match) return Number(match[1]);
  }
  return undefined;
}

/**
 * The HTTPS port a client must use to reach DevFn's HTTPS listener. While a forward is installed, clients use 443.
 * A forward that targets the dedicated forward port reaches the same sites as the HTTPS port. An older forward that
 * targets the HTTPS listener itself makes a direct connection to that port hang on macOS, so 443 is the only way in.
 */
export function clientHttpsPort(listenerPort: number, options: ForwardDetection = {}): number {
  const target = installedForwardTarget(options);
  return target === listenerPort || target === FORWARD_TARGET_PORT ? 443 : listenerPort;
}

/** The listener ports with the HTTPS one replaced by the port clients must use. */
export function clientListenerPorts<T extends { httpsPort: number }>(ports: T, options: ForwardDetection = {}): T {
  const httpsPort = clientHttpsPort(ports.httpsPort, options);
  return httpsPort === ports.httpsPort ? ports : { ...ports, httpsPort };
}
