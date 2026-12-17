import { readFileSync } from "node:fs";

/** Where `devfn forward-443 install` writes its packet-filter anchor (macOS). */
export const FORWARD_ANCHOR_FILE = "/etc/pf.anchors/com.superfunctions.devfn";
/** Overrides the anchor file location, on any platform, for tests and unusual installs. */
export const FORWARD_ANCHOR_FILE_ENV = "DEVFN_FORWARD_ANCHOR_FILE";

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
 * The HTTPS port a client must use to reach DevFn's HTTPS listener. While the forward is installed, the
 * listener's own port hangs when connected to directly on macOS, so clients use 443 instead.
 */
export function clientHttpsPort(listenerPort: number, options: ForwardDetection = {}): number {
  return installedForwardTarget(options) === listenerPort ? 443 : listenerPort;
}

/** The listener ports with the HTTPS one replaced by the port clients must use. */
export function clientListenerPorts<T extends { httpsPort: number }>(ports: T, options: ForwardDetection = {}): T {
  const httpsPort = clientHttpsPort(ports.httpsPort, options);
  return httpsPort === ports.httpsPort ? ports : { ...ports, httpsPort };
}
