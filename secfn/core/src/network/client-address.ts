import { SecFnConfigError } from "../errors.js";

import { ipRangeContains, parseIpAddress, parseIpRange, type IpAddress } from "./ip-address.js";

export interface ClientAddressConfig {
  /**
   * Addresses and CIDR ranges of the proxies in front of the service. Without any, the client is always the transport
   * peer and forwarded headers are never read.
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
 * front of the real ones are never reached. If every hop is trusted, the furthest one is the client.
 */
export function createClientAddressResolver(config: ClientAddressConfig = {}): ClientAddressResolver {
  const trustedProxies = (config.trustedProxies ?? []).map(parseIpRange);
  if (trustedProxies.some((range) => range.prefixLength === 0)) {
    throw new SecFnConfigError("trustedProxies cannot trust every address: any client could then choose its own");
  }
  const header = parseHeaderName(config.forwardedHeader ?? "x-forwarded-for");
  const isTrusted = (address: IpAddress) => trustedProxies.some((range) => ipRangeContains(range, address));

  return ({ peerAddress, headers }) => {
    const peer = parseIpAddress(peerAddress ?? "");
    if (!peer) return { ok: false, reason: "peer-invalid" };
    if (!isTrusted(peer)) return { ok: true, address: peer, source: "peer" };

    const forwarded = readHeader(headers, header);
    // Falling back to the proxy's own address would let a client that gets the header dropped pass as the proxy.
    if (forwarded === undefined) return { ok: false, reason: "forwarded-missing" };

    let client = peer;
    for (const hop of forwarded.split(",").reverse()) {
      const address = parseHop(hop);
      if (!address) return { ok: false, reason: "forwarded-invalid" };
      client = address;
      if (!isTrusted(address)) break;
    }
    return { ok: true, address: client, source: "forwarded" };
  };
}

function parseHeaderName(value: string): string {
  const name = String(value).toLowerCase();
  if (!/^[a-z0-9-]+$/.test(name)) {
    throw new SecFnConfigError("Invalid forwardedHeader name", { value });
  }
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
  const match = /^\[([^\]]*:[^\]]*)\](?::\d{1,5})?$/.exec(hop) ?? /^([\d.]+):\d{1,5}$/.exec(hop);
  return parseIpAddress(match?.[1] ?? hop);
}
