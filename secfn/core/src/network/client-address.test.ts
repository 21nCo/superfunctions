import { describe, expect, it } from "vitest";

import { SecFnConfigError } from "../errors.js";
import { createClientAddressResolver, type ClientAddressConfig, type ClientAddressRequest } from "./client-address.js";
import { ipRangeContains, normalizeIpAddress, parseIpAddress, parseIpRange } from "./ip-address.js";

const PROXY = "10.0.0.1";
const CLIENT = "203.0.113.7";

function resolve(config: ClientAddressConfig, peerAddress: ClientAddressRequest["peerAddress"], headers: Record<string, string> = {}) {
  const result = createClientAddressResolver(config)({ peerAddress, headers: new Headers(headers) });
  return result.ok ? `${result.source} ${result.address.text}` : result.reason;
}

const behindProxy = (forwarded: string) => resolve({ trustedProxies: ["10.0.0.0/8", "2001:db8:ffff::/48"] }, PROXY, { "x-forwarded-for": forwarded });

describe("address normalization", () => {
  it.each([
    ["192.0.2.1", "192.0.2.1"],
    ["::ffff:192.0.2.1", "192.0.2.1"],
    ["::FFFF:c000:0201", "192.0.2.1"],
    ["0:0:0:0:0:ffff:192.0.2.1", "192.0.2.1"],
    ["0000:0000:0000:0000:0000:ffff:c000:0201", "192.0.2.1"],
    ["2001:0DB8:0000:0000:0000:0000:0000:0001", "2001:db8::1"],
    ["2001:db8::1", "2001:db8::1"],
    ["2001:db8::0.0.0.1", "2001:db8::1"],
    ["2001:db8:0:1:1:1:1:1", "2001:db8:0:1:1:1:1:1"],
    ["2001:db8::1:1:1:1:1", "2001:db8:0:1:1:1:1:1"],
    ["2001:0:0:1:0:0:0:1", "2001:0:0:1::1"],
    ["2001:db8:0:0:1:0:0:1", "2001:db8::1:0:0:1"],
    ["1:0:0:0:0:0:0:0", "1::"],
    ["::", "::"],
    ["::1", "::1"],
    ["::192.0.2.1", "::c000:201"],
    ["fe80::1%en0", "fe80::1"],
  ])("normalizes %s to %s", (value, expected) => {
    expect(normalizeIpAddress(value)).toBe(expected);
  });

  it.each([
    "", " ", "localhost", "192.0.2", "192.0.2.1.1", "192.0.2.256", "192.0.02.1", "0xc0.0.2.1", "3221225985", "192.0.2.1 ",
    "192.0.2.1:80", "192.0.2.0/24", ":", ":::", "1::2::3", "1:2:3:4:5:6:7", "1:2:3:4:5:6:7:8:9", "1:2:3:4::5:6:7:8",
    ":1:2:3:4:5:6:7", "1:2:3:4:5:6:7:", "12345::", "g::", "192.0.2.1::", "::192.0.2.1:1", "::ffff:192.0.2.256",
    "[::1]", "2001:db8::1%en0", "fe80::1%", `${"0".repeat(100)}::1`,
  ])("rejects %j", (value) => {
    expect(normalizeIpAddress(value)).toBeUndefined();
  });
});

describe("address ranges", () => {
  it.each([
    ["10.0.0.0/8", "10.255.255.255", true],
    ["10.0.0.0/8", "11.0.0.0", false],
    ["192.0.2.128/25", "192.0.2.128", true],
    ["192.0.2.128/25", "192.0.2.127", false],
    ["192.0.2.1", "192.0.2.1", true],
    ["192.0.2.1", "192.0.2.2", false],
    ["10.0.0.0/8", "::ffff:10.1.2.3", true],
    ["::ffff:10.0.0.0/104", "10.1.2.3", true],
    ["::ffff:10.0.0.0/104", "11.1.2.3", false],
    ["0.0.0.0/0", "192.0.2.1", true],
    ["0.0.0.0/0", "2001:db8::1", false],
    ["::/0", "2001:db8::1", true],
    ["::/0", "::ffff:192.0.2.1", false],
    ["2001:db8::/33", "2001:db8:7fff::1", true],
    ["2001:db8::/33", "2001:db8:8000::1", false],
    ["2001:db8::1", "2001:db8::1", true],
    ["2001:db8::1", "2001:db8::2", false],
  ])("%s contains %s: %s", (range, address, expected) => {
    expect(ipRangeContains(parseIpRange(range), parseIpAddress(address)!)).toBe(expected);
  });

  it.each([
    "", "/8", "10.0.0.0/", "10.0.0.0/33", "10.0.0.0/08", "10.0.0.0/-1", "10.0.0.0/8/8", "10.0.0.5/8", "2001:db8::/129",
    "2001:db8::1/64", "::ffff:0:0/90", "fe80::1%en0", "proxy.example.com",
  ])("rejects %j", (value) => {
    expect(() => parseIpRange(value)).toThrow(SecFnConfigError);
  });
});

describe("client address", () => {
  it.each([undefined, null, "", "unknown", "10.0.0.1:443"])("has no client for the peer address %j", (peer) => {
    expect(resolve({ trustedProxies: ["10.0.0.0/8"] }, peer, { "x-forwarded-for": CLIENT })).toBe("peer-invalid");
  });

  it.each([
    ["no proxy is configured", {}, PROXY],
    ["the peer is outside the trusted ranges", { trustedProxies: ["10.0.0.0/8"] }, "198.51.100.9"],
    ["the peer is outside the trusted ranges on an IPv6 socket", { trustedProxies: ["10.0.0.0/8"] }, "::ffff:198.51.100.9"],
    ["an IPv6 peer is outside the trusted ranges", { trustedProxies: ["10.0.0.0/8", "2001:db8::/48"] }, "2001:db8:1::9"],
  ])("ignores forwarded headers when %s", (_name, config, peer) => {
    const spoofed = { "x-forwarded-for": PROXY, "x-real-ip": PROXY, "cf-connecting-ip": PROXY, forwarded: `for=${PROXY}` };
    expect(resolve(config, peer, spoofed)).toBe(`peer ${normalizeIpAddress(peer)}`);
  });

  it.each([
    ["one hop", CLIENT, CLIENT],
    ["a mapped hop", `::ffff:${CLIENT}`, CLIENT],
    ["an IPv6 hop", "2001:DB8:0:0::7", "2001:db8::7"],
    ["a hop with a port", `${CLIENT}:4711`, CLIENT],
    ["a bracketed IPv6 hop", "[2001:db8::7]", "2001:db8::7"],
    ["a bracketed IPv6 hop with a port", "[2001:db8::7]:4711", "2001:db8::7"],
    ["trusted hops after the client", `${CLIENT}, 2001:db8:ffff::2 ,10.0.0.2`, CLIENT],
    ["a spoofed hop before the client", `198.51.100.1, ${CLIENT}`, CLIENT],
    ["a spoofed trusted hop before the client", `10.0.0.9, ${CLIENT}, 10.0.0.2`, CLIENT],
    ["a malformed value before the client", `", unknown,, ${CLIENT}`, CLIENT],
    ["a hop with the highest port", `${CLIENT}:65535`, CLIENT],
  ])("behind a trusted proxy, reads %s", (_name, forwarded, expected) => {
    expect(behindProxy(forwarded)).toBe(`forwarded ${expected}`);
  });

  it.each(["", "unknown", `${CLIENT},`, `${CLIENT}, unknown, 10.0.0.2`, "192.0.2.1:port", "192.0.2.1:65536", "[2001:db8::7]:65536", "[192.0.2.1]", "2001:db8::7]:80", "for=192.0.2.1"])(
    "has no client behind a trusted proxy for the hops %j",
    (forwarded) => {
      expect(behindProxy(forwarded)).toBe("forwarded-invalid");
    },
  );

  it("does not take the proxy for the client when the header is missing", () => {
    expect(resolve({ trustedProxies: [PROXY] }, PROXY, { "x-real-ip": CLIENT })).toBe("forwarded-missing");
  });

  it("does not take a proxy for the client when every hop is trusted", () => {
    expect(behindProxy("10.0.0.3, 10.0.0.2")).toBe("forwarded-missing");
  });

  it("trusts a proxy that connects over an IPv6 socket", () => {
    expect(resolve({ trustedProxies: [PROXY] }, `::ffff:${PROXY}`, { "x-forwarded-for": CLIENT })).toBe(`forwarded ${CLIENT}`);
  });

  it.each(["X-Real-IP", "X.Client_IP"])("reads only the configured header %s", (forwardedHeader) => {
    const config = { trustedProxies: [PROXY], forwardedHeader };
    expect(resolve(config, PROXY, { [forwardedHeader]: CLIENT, "x-forwarded-for": "198.51.100.1" })).toBe(`forwarded ${CLIENT}`);
  });

  it.each([
    [{ "x-forwarded-for": `198.51.100.1, ${CLIENT}` }, { ok: true, source: "forwarded", address: parseIpAddress(CLIENT) }],
    [{ "x-forwarded-for": ["198.51.100.1", CLIENT] }, { ok: true, source: "forwarded", address: parseIpAddress(CLIENT) }],
    [{ "x-forwarded-for": undefined }, { ok: false, reason: "forwarded-missing" }],
    [{}, { ok: false, reason: "forwarded-missing" }],
  ])("reads Node headers %j", (headers, expected) => {
    expect(createClientAddressResolver({ trustedProxies: [PROXY] })({ peerAddress: PROXY, headers })).toEqual(expected);
  });

  it("keeps the configuration it was created with", () => {
    const trustedProxies = [PROXY];
    const resolver = createClientAddressResolver({ trustedProxies });
    trustedProxies.push("198.51.100.9");
    expect(resolver({ peerAddress: "198.51.100.9", headers: { "x-forwarded-for": CLIENT } })).toMatchObject({ source: "peer" });
  });

  it.each<ClientAddressConfig>([
    { trustedProxies: ["proxy.example.com"] },
    { trustedProxies: ["0.0.0.0/0"] },
    { trustedProxies: ["::/0"] },
    { trustedProxies: ["::ffff:0:0/96"] },
    { trustedProxies: ["fe80::1"] },
    { trustedProxies: ["fe80::/64"] },
    { trustedProxies: ["8000::/1"] },
    { forwardedHeader: "" },
    { forwardedHeader: "x-\u212Aey" },
    { forwardedHeader: "x-forwarded-for, x-real-ip" },
    { forwardedHeader: "Forwarded" },
  ])("refuses the configuration %j", (config) => {
    expect(() => createClientAddressResolver(config)).toThrow(SecFnConfigError);
  });
});
