import { SecFnConfigError } from "../errors.js";

import { ipRangeContains, parseIpAddress, parseIpRange, type IpAddress } from "./ip-address.js";

const LINK_LOCAL = parseIpRange("fe80::/10");

export interface ClientAddressConfig {
  /**
   * Addresses and CIDR ranges of the proxies in front of the service. Without any, the client is always the transport
   * peer and forwarded headers are never read. Clients must not have an address in these ranges: one that does cannot
   * be told apart from a proxy and is not resolved.
   */
  trustedProxies?: readonly string[];
  /**
   * The one header every trusted proxy sets or appends to, `x-forwarded-for` by default. It holds one address (such as
   * `x-real-ip`) or a comma-separated list with the nearest hop last. No other header is read, because a proxy may
   * pass on the ones it does not manage exactly as the client sent them.
   */
  forwardedHeader?: string;
}

/** Fetch `Headers`, or Node's `request.headers` (lower-case names). */
export type ClientAddressHeaders =
  | { get(name: string): string | null }
  | { readonly [name: string]: string | readonly string[] | undefined };

export interface ClientAddressRequest {
  /**
   * The address of the connection as the transport reports it, never a value the client can set: Node's
   * `request.socket.remoteAddress`, or the platform's own client address where no socket is exposed.
   */
  peerAddress: string | null | undefined;
  headers: ClientAddressHeaders;
}

/** `forwarded-missing`: a trusted proxy sent the request without naming a client that is not itself a trusted proxy. */
export type ClientAddressFailure = "peer-invalid" | "forwarded-missing" | "forwarded-invalid";

/** A failure means the client is unknown, so an address policy must deny the request instead of skipping its check. */
export type ClientAddressResult =
  | { readonly ok: true; readonly address: IpAddress; readonly source: "peer" | "forwarded" }
  | { readonly ok: false; readonly reason: ClientAddressFailure };

export type ClientAddressResolver = (request: ClientAddressRequest) => ClientAddressResult;

/**
 * Creates a resolver for the client address. The configuration is checked and copied here; an invalid one throws
 * `SecFnConfigError`.
 *
 * A peer that is not a trusted proxy is the client, whatever headers it sends. For a trusted peer, the forwarded hops
 * are read from the nearest back and the first one that is not a trusted proxy is the client, so hops a client puts in
 * front of the real ones are never reached.
 */
export function createClientAddressResolver(config: ClientAddressConfig = {}): ClientAddressResolver {
  const trustedProxies = (config.trustedProxies ?? []).map(parseIpRange);
  if (trustedProxies.some((range) => range.prefixLength === 0)) {
    throw new SecFnConfigError("trustedProxies cannot trust every address: any client could then choose its own");
  }
  // The same link-local address can belong to another host on each interface, so it cannot identify a proxy.
  if (trustedProxies.some((range) => ipRangeContains(range, LINK_LOCAL.address) || ipRangeContains(LINK_LOCAL, range.address))) {
    throw new SecFnConfigError("trustedProxies cannot include link-local addresses (fe80::/10)");
  }
  const header = parseHeaderName(config.forwardedHeader ?? "x-forwarded-for");
  const isTrusted = (address: IpAddress) => trustedProxies.some((range) => ipRangeContains(range, address));

  return ({ peerAddress, headers }) => {
    const peer = parseIpAddress(peerAddress ?? "");
    if (!peer) return { ok: false, reason: "peer-invalid" };
    if (!isTrusted(peer)) return { ok: true, address: peer, source: "peer" };

    const forwarded = readHeader(headers, header);
    for (const hop of forwarded?.split(",").reverse() ?? []) {
      const address = parseHop(hop);
      if (!address) return { ok: false, reason: "forwarded-invalid" };
      if (!isTrusted(address)) return { ok: true, address, source: "forwarded" };
    }
    // Falling back to a proxy's address would let a client that gets the header dropped on the way pass as that proxy.
    return { ok: false, reason: "forwarded-missing" };
  };
}

function parseHeaderName(value: string): string {
  // The RFC 9110 field-name grammar, checked before lower-casing maps any other character into it.
  if (typeof value !== "string" || !/^[\w!#$%&'*+.^`|~-]+$/.test(value)) {
    throw new SecFnConfigError("Invalid forwardedHeader name", { value });
  }
  const name = value.toLowerCase();
  if (name === "forwarded") {
    throw new SecFnConfigError("The RFC 7239 Forwarded header is not supported; use a header that lists addresses");
  }
  return name;
}

function readHeader(headers: ClientAddressHeaders, name: string): string | undefined {
  const value = typeof headers.get === "function" ? headers.get(name) : (headers as Record<string, unknown>)[name];
  if (Array.isArray(value)) return value.length > 0 ? value.join(",") : undefined;
  return typeof value === "string" ? value : undefined;
}

/** Some proxies add the client's port: `192.0.2.1:4711` or `[2001:db8::1]:4711`. */
function parseHop(value: string): IpAddress | undefined {
  const hop = value.trim();
  const match = /^\[([^\]]*:[^\]]*)\](?::(\d{1,5}))?$/.exec(hop) ?? /^([\d.]+):(\d{1,5})$/.exec(hop);
  if (Number(match?.[2] ?? 0) > 65_535) return undefined;
  return parseIpAddress(match?.[1] ?? hop);
}
