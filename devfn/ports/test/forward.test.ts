import { expect, it } from "vitest";

import { clientHttpsPort, clientListenerPorts, installedForwardTarget } from "../src/index.js";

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
