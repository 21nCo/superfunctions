import { expect, it } from "vitest";

import { FORWARD_TARGET_PORT, clientHttpsPort, clientListenerPorts, forwardTargetPortFor, installedForwardTarget, requestedProxySettings } from "../src/index.js";

const anchor = [
  "# Managed by devfn forward-443. Redirects loopback port 443 to DevFn's HTTPS listener; nothing else.",
  "rdr on lo0 inet proto tcp from any to 127.0.0.1 port 443 -> 127.0.0.1 port 8443",
  "rdr on lo0 inet6 proto tcp from any to ::1 port 443 -> ::1 port 8443",
  "",
].join("\n");
const installed = { platform: "darwin" as const, env: {}, read: () => anchor };

it("reads the redirect target from the installed anchor", () => {
  expect(installedForwardTarget(installed)).toBe(8443);
});

it("reports no forward when the anchor is missing, unrelated or on another platform", () => {
  expect(installedForwardTarget({ platform: "darwin", env: {}, read: () => { throw new Error("ENOENT"); } })).toBeUndefined();
  expect(installedForwardTarget({ platform: "darwin", env: {}, read: () => "# empty\n" })).toBeUndefined();
  expect(installedForwardTarget({ ...installed, platform: "linux" })).toBeUndefined();
});

it("honours the anchor file override on any platform", () => {
  expect(installedForwardTarget({ platform: "linux", env: { DEVFN_FORWARD_ANCHOR_FILE: "/tmp/test-anchor" }, read: () => anchor })).toBe(8443);
});

it("reads the override path", () => {
  const seen: string[] = [];
  installedForwardTarget({ platform: "darwin", env: { DEVFN_FORWARD_ANCHOR_FILE: "/tmp/test-anchor" }, read: (file) => { seen.push(file); return anchor; } });
  expect(seen).toEqual(["/tmp/test-anchor"]);
});

it("sends clients to 443 only for the forwarded listener port", () => {
  expect(clientHttpsPort(8443, installed)).toBe(443);
  expect(clientHttpsPort(9443, installed)).toBe(9443);
  expect(clientListenerPorts({ httpPort: 8080, httpsPort: 8443 }, installed)).toEqual({ httpPort: 8080, httpsPort: 443 });
  expect(clientListenerPorts({ httpPort: 8080, httpsPort: 8443 }, { platform: "darwin", env: {}, read: () => "" })).toEqual({ httpPort: 8080, httpsPort: 8443 });
});

it("sends clients to 443 for any installed forward, and keeps the HTTPS port direct when the dedicated port is the target", () => {
  const dedicated = { platform: "darwin" as const, env: {}, read: () => `rdr on lo0 inet proto tcp from any to 127.0.0.1 port 443 -> 127.0.0.1 port ${FORWARD_TARGET_PORT}\n` };
  expect(installedForwardTarget(dedicated)).toBe(8445);
  expect(clientHttpsPort(8443, dedicated)).toBe(443);
  expect(clientHttpsPort(9443, dedicated)).toBe(443);
  expect(clientHttpsPort(8443, { platform: "darwin", env: {}, read: () => "" })).toBe(8443);
});

it("binds the dedicated forward target listener on macOS only, and reserves it from the proxy settings", () => {
  expect(forwardTargetPortFor("darwin")).toBe(8445);
  expect(forwardTargetPortFor("linux")).toBeUndefined();
  expect(() => requestedProxySettings({ DEVFN_PROXY_HTTPS_PORT: "8445" }, "darwin")).toThrow(/forward target port 8445/);
  expect(requestedProxySettings({ DEVFN_PROXY_HTTPS_PORT: "8445" }, "linux").httpsPort).toBe(8445);
});
