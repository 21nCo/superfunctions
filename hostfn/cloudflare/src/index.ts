export interface WorkerRoute {
  pattern: string;
  script: string;
}

export interface CloudflareRequest {
  method: 'GET' | 'POST' | 'PUT';
  body?: WorkerRoute;
}

/** Performs a Cloudflare API request and returns the unwrapped result. */
export type CloudflareTransport = (
  path: string,
  token: string,
  request: CloudflareRequest,
) => Promise<unknown>;

export interface CloudflareErrorDetail {
  code?: number;
  message: string;
}

export class CloudflareApiError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly errors: readonly CloudflareErrorDetail[] = [],
  ) {
    super(message);
    this.name = 'CloudflareApiError';
  }
}

export type RouteOutcome = 'created' | 'ok' | 'updated';

export interface RouteSyncResult extends WorkerRoute {
  outcome: RouteOutcome;
}

export interface RouteSyncSummary {
  zoneId: string;
  dryRun: boolean;
  created: number;
  ok: number;
  updated: number;
  routes: RouteSyncResult[];
}

export type SyncZoneRoutesOptions = (
  | { zoneId: string; zoneName?: never }
  | { zoneId?: never; zoneName: string }
) & {
  accountId?: string;
  routes: readonly WorkerRoute[];
  token: string;
  cloudflare?: CloudflareTransport;
  dryRun?: boolean;
  log?: (result: RouteSyncResult) => void;
};

type ExistingRoute = { id: string; pattern: string; script?: string | null };
type Zone = { id: string; name: string; account?: { id: string } };
const cloudflareId = /^[a-zA-Z0-9_-]+$/;

function redact(message: string, token: string): string {
  return message.replaceAll(token, '[redacted]');
}

function getErrorDetails(payload: unknown, token: string): CloudflareErrorDetail[] {
  if (!payload || typeof payload !== 'object' || !('errors' in payload) || !Array.isArray(payload.errors)) {
    return [];
  }
  return payload.errors.flatMap((error: unknown) => {
    if (!error || typeof error !== 'object' || !('message' in error) || typeof error.message !== 'string') {
      return [];
    }
    const code = 'code' in error && typeof error.code === 'number' ? error.code : undefined;
    return [{ code, message: redact(error.message, token) }];
  });
}

const fetchCloudflare: CloudflareTransport = async (path, token, { method, body }) => {
  const response = await fetch(`https://api.cloudflare.com/client/v4${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: 'error',
  });
  const payload = await response.json().catch(() => null);
  const errors = getErrorDetails(payload, token);
  if (!response.ok || payload?.success !== true || errors.length > 0 || !('result' in payload)) {
    const details = errors.map(({ code, message }) => code === undefined ? message : `${code}: ${message}`);
    const message = [`Cloudflare API request failed (HTTP ${response.status})`, ...details].join(': ');
    throw new CloudflareApiError(message, response.status, errors);
  }
  return payload.result;
};

async function request(
  transport: CloudflareTransport,
  path: string,
  token: string,
  options: CloudflareRequest,
): Promise<unknown> {
  try {
    return await transport(path, token, options);
  } catch (error) {
    if (error instanceof CloudflareApiError) {
      throw new CloudflareApiError(redact(error.message, token), error.status, getErrorDetails(error, token));
    }
    const message = error instanceof Error ? error.message : typeof error === 'string' ? error : 'Unknown error';
    throw new CloudflareApiError(redact(`Cloudflare API request failed: ${message}`, token));
  }
}

function isZone(value: unknown): value is Zone {
  return value !== null && typeof value === 'object'
    && 'id' in value && typeof value.id === 'string' && cloudflareId.test(value.id)
    && 'name' in value && typeof value.name === 'string';
}

function isExistingRoute(value: unknown): value is ExistingRoute {
  return value !== null && typeof value === 'object'
    && 'id' in value && typeof value.id === 'string' && cloudflareId.test(value.id)
    && 'pattern' in value && typeof value.pattern === 'string'
    && (!('script' in value) || value.script === null || typeof value.script === 'string');
}

function foldHostname(pattern: string): string {
  return pattern.replace(/^((?:https?:\/\/)?)([^/]+)/i, (_match, scheme: string, hostname: string) => (
    scheme + hostname.toLowerCase()
  ));
}

async function resolveZoneId(
  zoneName: string,
  accountId: string | undefined,
  token: string,
  transport: CloudflareTransport,
): Promise<string> {
  const name = zoneName.trim().toLowerCase();
  // The API filters by exact name and account before paging. One page can distinguish zero, one, and many matches.
  const query = new URLSearchParams({ name, per_page: '50' });
  if (accountId !== undefined) query.set('account.id', accountId);
  const result = await request(transport, `/zones?${query}`, token, { method: 'GET' });
  if (!Array.isArray(result) || !result.every(isZone)) {
    throw new CloudflareApiError('Cloudflare returned an invalid zone list');
  }
  const zones = result.filter(zone => zone.name.toLowerCase() === name && (accountId === undefined || zone.account?.id === accountId));
  if (zones.length === 0) throw new CloudflareApiError(`Cloudflare zone not found: ${redact(zoneName, token)}`);
  if (zones.length > 1) throw new CloudflareApiError(`Cloudflare zone name is ambiguous: ${redact(zoneName, token)}`);
  return zones[0].id;
}

/** Reconcile the specified routes. Routes outside the desired list are unaffected. */
export async function syncZoneRoutes(options: SyncZoneRoutesOptions): Promise<RouteSyncSummary> {
  const { zoneId, zoneName, routes, cloudflare = fetchCloudflare, dryRun = false, log } = options;
  const token = options.token?.trim();
  if (!token) throw new TypeError('A Cloudflare API token is required');
  const accountId = options.accountId?.trim();
  if (accountId === '') throw new TypeError('A Cloudflare account ID must not be blank');
  if ((zoneId === undefined) === (zoneName === undefined) || !(zoneId ?? zoneName)?.trim()) {
    throw new TypeError('Specify exactly one Cloudflare zone ID or zone name');
  }
  if (zoneId !== undefined && !cloudflareId.test(zoneId)) throw new TypeError('Invalid Cloudflare zone ID');
  if (new Set(routes.map(route => route.pattern)).size !== routes.length) {
    throw new TypeError('Route patterns must be unique');
  }

  const id = zoneId ?? await resolveZoneId(zoneName!, accountId, token, cloudflare);
  const path = `/zones/${encodeURIComponent(id)}/workers/routes`;
  const existing = await request(cloudflare, path, token, { method: 'GET' });
  if (!Array.isArray(existing) || !existing.every(isExistingRoute)) {
    throw new CloudflareApiError('Cloudflare returned an invalid Workers route list');
  }
  const byPattern = new Map(existing.map(route => [route.pattern, route]));
  // The list API has no creation date, and older routes match hostnames case-sensitively.
  const reservedPatterns = new Set(existing.map(route => foldHostname(route.pattern)));
  for (const { pattern } of routes) {
    if (byPattern.has(pattern)) continue;
    const folded = foldHostname(pattern);
    if (reservedPatterns.has(folded)) {
      throw new CloudflareApiError(
        `Route differs from another pattern only in hostname case: ${redact(pattern, token)}. Use one spelling for new routes and preserve existing spellings.`,
      );
    }
    reservedPatterns.add(folded);
  }
  const summary: RouteSyncSummary = { zoneId: id, dryRun, created: 0, ok: 0, updated: 0, routes: [] };

  for (const { pattern, script } of routes) {
    const current = byPattern.get(pattern);
    const outcome = !current ? 'created' : current.script === script ? 'ok' : 'updated';
    const body = { pattern, script };
    if (!dryRun && outcome === 'created') {
      await request(cloudflare, path, token, { method: 'POST', body });
    } else if (!dryRun && outcome === 'updated' && current) {
      await request(cloudflare, `${path}/${encodeURIComponent(current.id)}`, token, { method: 'PUT', body });
    }
    const result: RouteSyncResult = { ...body, outcome };
    summary[outcome]++;
    summary.routes.push(result);
    log?.({ ...result });
  }
  return summary;
}
