import { SecFnConfigError } from "../errors.js";

/**
 * An address in its one normalized form. An IPv4-mapped IPv6 address (`::ffff:192.0.2.1`) becomes the IPv4 address it
 * carries, so the same client compares equal whichever socket family accepted the connection.
 */
export interface IpAddress {
  readonly family: 4 | 6;
  /** 4 or 16 bytes, most significant first. */
  readonly bytes: readonly number[];
  /** Dotted decimal, or the RFC 5952 form for IPv6. */
  readonly text: string;
}

export interface IpRange {
  readonly address: IpAddress;
  readonly prefixLength: number;
}

const MAPPED_PREFIX_BYTES = 12;
const MAPPED_PREFIX_BITS = MAPPED_PREFIX_BYTES * 8;

/** Parses an address strictly. Returns `undefined` for anything else, including a port, a range or a host name. */
export function parseIpAddress(value: string): IpAddress | undefined {
  // Node appends the interface to a link-local peer address (`fe80::1%eth0`). It names a local interface, not the client.
  const zone = /^(fe[89ab][0-9a-f]:[0-9a-f:.]*)%[0-9a-z_.-]+$/i.exec(value);
  const bytes = parseBytes(zone?.[1] ?? value);
  return bytes && toIpAddress(bytes);
}

/** The normalized text of an address, or `undefined` if the value is not one. */
export function normalizeIpAddress(value: string): string | undefined {
  return parseIpAddress(value)?.text;
}

/**
 * Parses a CIDR range, or a single address as a range of one. Throws `SecFnConfigError` when the value is malformed or
 * has bits set after its prefix, since `10.0.0.5/8` does not say which of the two was meant.
 */
export function parseIpRange(value: string): IpRange {
  const range = tryParseIpRange(value);
  if (!range) {
    throw new SecFnConfigError("Invalid IP address or CIDR range", { value });
  }
  return range;
}

/** An IPv4 range holds only IPv4 (and IPv4-mapped) addresses, and an IPv6 range only IPv6 ones: `::/0` has no IPv4. */
export function ipRangeContains(range: IpRange, address: IpAddress): boolean {
  if (range.address.family !== address.family) return false;
  return range.address.bytes.every(
    (byte, index) => byte === (address.bytes[index]! & byteMask(range.prefixLength, index)),
  );
}

function tryParseIpRange(value: string): IpRange | undefined {
  if (typeof value !== "string") return undefined;
  const [base = "", prefix, ...rest] = value.split("/");
  const bytes = parseBytes(base);
  if (!bytes || rest.length > 0) return undefined;
  if (prefix !== undefined && !/^(?:0|[1-9]\d{0,2})$/.test(prefix)) return undefined;
  const prefixLength = prefix === undefined ? bytes.length * 8 : Number(prefix);
  if (prefixLength > bytes.length * 8) return undefined;
  if (bytes.some((byte, index) => (byte & ~byteMask(prefixLength, index)) !== 0)) return undefined;
  // A mapped base with a prefix under 96 always has bits set after it, so it was rejected above.
  return {
    address: toIpAddress(bytes),
    prefixLength: isIpv4Mapped(bytes) ? prefixLength - MAPPED_PREFIX_BITS : prefixLength,
  };
}

function byteMask(prefixLength: number, index: number): number {
  const bits = Math.min(8, Math.max(0, prefixLength - index * 8));
  return (0xff << (8 - bits)) & 0xff;
}

function isIpv4Mapped(bytes: readonly number[]): boolean {
  return bytes.length === 16 && bytes.slice(0, MAPPED_PREFIX_BYTES).every((byte, index) => byte === (index < 10 ? 0 : 0xff));
}

function toIpAddress(bytes: readonly number[]): IpAddress {
  const normalized = isIpv4Mapped(bytes) ? bytes.slice(MAPPED_PREFIX_BYTES) : bytes;
  return normalized.length === 4
    ? { family: 4, bytes: normalized, text: normalized.join(".") }
    : { family: 6, bytes: normalized, text: formatIpv6(normalized) };
}

function parseBytes(value: string): number[] | undefined {
  // The longest valid form is an IPv6 address with a dotted-decimal tail, at 45 characters.
  if (typeof value !== "string" || value.length > 45) return undefined;
  return value.includes(":") ? parseIpv6(value) : parseIpv4(value);
}

function parseIpv4(value: string): number[] | undefined {
  const parts = value.split(".");
  // Leading zeros are refused because some parsers read them as octal.
  if (parts.length !== 4 || !parts.every((part) => /^(?:0|[1-9]\d{0,2})$/.test(part))) return undefined;
  const bytes = parts.map(Number);
  return bytes.every((byte) => byte <= 0xff) ? bytes : undefined;
}

function parseIpv6(value: string): number[] | undefined {
  const halves = value.split("::");
  if (halves.length > 2) return undefined;
  const [head, tail] = halves.map((half, index) => parseIpv6Groups(half, index === halves.length - 1));
  if (!head) return undefined;
  if (halves.length === 1) return head.length === 16 ? head : undefined;
  // `::` stands for at least one group.
  if (!tail || head.length + tail.length > 14) return undefined;
  return [...head, ...new Array<number>(16 - head.length - tail.length).fill(0), ...tail];
}

function parseIpv6Groups(value: string, endsAddress: boolean): number[] | undefined {
  if (value === "") return [];
  const bytes: number[] = [];
  const groups = value.split(":");
  for (const [index, group] of groups.entries()) {
    if (/^[0-9a-f]{1,4}$/i.test(group)) {
      const number = Number.parseInt(group, 16);
      bytes.push(number >> 8, number & 0xff);
      continue;
    }
    const ipv4 = endsAddress && index === groups.length - 1 ? parseIpv4(group) : undefined;
    if (!ipv4) return undefined;
    bytes.push(...ipv4);
  }
  return bytes;
}

/** RFC 5952: lower case, no leading zeros, and `::` for the first longest run of two or more zero groups. */
function formatIpv6(bytes: readonly number[]): string {
  const groups = Array.from({ length: 8 }, (_, index) => ((bytes[index * 2]! << 8) | bytes[index * 2 + 1]!).toString(16));
  let start = 0;
  let length = 0;
  for (let from = 0; from < groups.length; from += 1) {
    let to = from;
    while (groups[to] === "0") to += 1;
    if (to - from > length) {
      start = from;
      length = to - from;
    }
  }
  if (length < 2) return groups.join(":");
  return `${groups.slice(0, start).join(":")}::${groups.slice(start + length).join(":")}`;
}
