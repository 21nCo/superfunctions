// Fixtures for the Cloudflare child-token minter. Every ID and token here is
// made up and built at run time: IDs are a counter padded to 32 hex digits.
import type { CloudflarePermissionCatalogue, CloudflareTokenScope } from '../../src/cloudflare-tokens/index.js';

/** A fake 32-hex-digit Cloudflare ID: `n` padded with zeros. */
export function cfId(n: number): string {
  return n.toString(16).padStart(32, '0');
}

export const ACCOUNT = cfId(0xacc);
export const OTHER_ACCOUNT = cfId(0xacd);
export const ZONE_A = cfId(0x2a);
export const ZONE_B = cfId(0x2b);
export const TOKEN_ID = cfId(0x70);
export const PARENT_TOKEN = 'test-parent-api-token';
/** A child token value of Cloudflare's 40-character shape, built at run time. */
export function childToken(n = 1): string {
  return `test-child-token-${n}-`.padEnd(40, 'x');
}

export const GROUPS = {
  accountRead: cfId(0xa1),
  workersWrite: cfId(0xa2),
  dnsRead: cfId(0xb1),
  dnsWrite: cfId(0xb2),
  scriptWrite: cfId(0xc1),
} as const;

export const CATALOGUE: CloudflarePermissionCatalogue = {
  [GROUPS.accountRead]: { access: 'read', resource: 'account' },
  [GROUPS.workersWrite]: { access: 'write', resource: 'account' },
  [GROUPS.dnsRead]: { access: 'read', resource: 'zone' },
  [GROUPS.dnsWrite]: { access: 'write', resource: 'zone' },
  [GROUPS.scriptWrite]: { access: 'write', resource: 'workersScript' },
};

export const PARENT_SCOPE: CloudflareTokenScope = {
  account: ACCOUNT,
  permissionGroups: [GROUPS.accountRead, GROUPS.dnsRead, GROUPS.dnsWrite, GROUPS.scriptWrite],
  zones: ['*'],
  workersScripts: ['omr-*'],
  lifetime: 3600,
};

export const NOW_MS = Date.UTC(2026, 10, 28, 12, 0, 0);
export const SESSION = 'session-1';

export interface RecordedCall {
  readonly method: string;
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly body: string | undefined;
}

/**
 * One recorded answer: a status and body; `echo`, a 200 echoing the POST body
 * as Cloudflare does (with `overrides` applied to the result); a thrown
 * transport error; a request that never answers until aborted; one that never
 * settles at all, abort or not; or `then`, given once `after` resolves.
 */
export type RecordedResponse =
  | { status: number; body?: unknown }
  | { echo: Record<string, unknown>; status?: number }
  | { throws: unknown }
  | { hang: true }
  | { never: true }
  | { after: Promise<unknown>; then: RecordedResponse };

/** A promise and the function that resolves it, for pausing a recorded answer. */
export function gate(): { opened: Promise<void>; open: () => void } {
  let open = (): void => undefined;
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { opened, open };
}

/** A `fetch` that answers from a queue of recorded responses and records each call. */
export function recordingFetch(responses: RecordedResponse[] = [{ echo: {} }]): { fetch: typeof fetch; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const queue = [...responses];
  const fake = (async (input: unknown, init?: RequestInit) => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, key) => (headers[key] = value));
    calls.push({ method: init?.method ?? 'GET', url: String(input), headers, body: typeof init?.body === 'string' ? init.body : undefined });
    const next = queue.shift();
    if (!next) throw new Error('No recorded response left');
    return answer(next, init);
  }) as typeof fetch;
  return { fetch: fake, calls };
}

async function answer(next: RecordedResponse, init: RequestInit | undefined): Promise<Response> {
  if ('after' in next) {
    await next.after;
    return answer(next.then, init);
  }
  if ('never' in next) return new Promise<Response>(() => undefined);
  if ('throws' in next) throw next.throws;
  if ('echo' in next) return new Response(JSON.stringify(recordedToken(String(init?.body), next.echo)), { status: next.status ?? 200 });
  if ('hang' in next) {
    return new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))));
  }
  const text = next.body === undefined ? null : typeof next.body === 'string' ? next.body : JSON.stringify(next.body);
  return new Response(text, { status: next.status, headers: { 'content-type': 'application/json' } });
}

/** Cloudflare's v4 envelope. */
export function envelope(result: unknown, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { success: true, errors: [], messages: [], result, ...extra };
}

export function failure(code: number, message: string): Record<string, unknown> {
  return { success: false, errors: [{ code, message }], messages: [], result: null };
}

/**
 * A recorded `POST /accounts/{id}/tokens` answer, in the shape Cloudflare
 * documents: the request's name, policies (each echoed with an `id`, and
 * permission groups with their `name`) and `expires_on`, plus the token `value`.
 */
export function recordedToken(request: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const sent = JSON.parse(request) as { name: string; expires_on: string; policies: { permission_groups: { id: string }[]; resources: Record<string, string> }[] };
  return envelope({
    id: TOKEN_ID,
    name: sent.name,
    status: 'active',
    issued_on: '2026-11-28T12:00:00Z',
    modified_on: '2026-11-28T12:00:00Z',
    not_before: '2026-11-28T12:00:00Z',
    expires_on: sent.expires_on,
    policies: sent.policies.map((policy, i) => ({
      id: cfId(0xf0 + i),
      effect: 'allow',
      permission_groups: policy.permission_groups.map((group) => ({ id: group.id, name: 'Example Permission Group' })),
      resources: policy.resources,
    })),
    condition: {},
    value: childToken(),
    ...overrides,
  });
}
