import { describe, expect, it } from "vitest";

import { parseProxyOwner } from "../src/index.js";

describe("proxy owner record ports", () => {
  it("round-trips the recorded admin and listener ports and accepts a legacy record without them", () => {
    const ports = { adminPort: 2999, httpPort: 80, httpsPort: 443 };
    expect(parseProxyOwner(JSON.stringify({ pid: 12, birthSignature: "sig", ports })).ports).toEqual(ports);
    expect(parseProxyOwner(JSON.stringify({ pid: 12, birthSignature: "sig" })).ports).toBeUndefined();
  });

  it("rejects a malformed recorded port", () => {
    for (const ports of [{ adminPort: 0, httpPort: 80, httpsPort: 443 }, { adminPort: 2999, httpPort: 80 }, { adminPort: "2999", httpPort: 80, httpsPort: 443 }, null, 5]) {
      expect(() => parseProxyOwner(JSON.stringify({ pid: 12, ports })), JSON.stringify(ports)).toThrow("Invalid proxy owner record.");
    }
  });
});
