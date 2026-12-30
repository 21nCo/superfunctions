import type { Route } from '@superfunctions/http';
import { AuthFnConfigError } from 'authfn/core/errors';
import { createAuthFnRouteMeta } from 'authfn/http/router';
import { handleOAuth, OAuthError, oauthJson } from '../http.js';
import type { OAuthProviderRuntime } from '../runtime.js';
import type { OAuthClientRegistrationConfig, OAuthProviderClient } from '../types.js';
import {
  BodyTimeoutError,
  declaresMoreThan,
  fetchMetadataDocument,
  isMetadataDocumentClientId,
  readCappedJson,
  type MetadataDocumentFetch
} from './document.js';
import {
  allowsStoredRedirectUri,
  isNativeSchemeName,
  isPlainObject,
  readPublicClientMetadata,
  redirectPolicyOf,
  SUPPORTED_GRANT_TYPES
} from './metadata.js';
import { InvalidRegisteredClientError, isStoredRegisteredClient } from './shared-client-store.js';
import {
  admitRegistrationEvent,
  applyDocumentRefetch,
  awaitRegisteredClientStore,
  claimDocumentRefetch,
  createDocumentClient,
  documentClaimId,
  documentClaimTime,
  findDocumentClient,
  findRegisteredClient,
  insertRegisteredClient,
  REGISTERED_CLIENT_ID_PATTERN,
  REGISTERED_CLIENT_ID_PREFIX,
  type DocumentClientRecord,
  type RegistrationEventKind,
  type RegistrationLimits
} from './store.js';

export { createRegistrationSchema } from './store.js';

export const OAUTH_REGISTRATION_PATH = '/oauth/register';

const MAX_REGISTRATION_BODY_BYTES = 64 * 1024;
/** A registration request body must arrive within 5 seconds. */
export const REGISTRATION_BODY_TIMEOUT_MS = 5000;
const DEFAULT_LIMITS: RegistrationLimits = { perIp: 20, global: 200, windowSeconds: 3600 };
/**
 * A metadata document is refetched at most once per 5 minutes across all
 * instances, and kept in memory for up to 1000 clients per process.
 */
const DOCUMENT_CACHE_MS = 5 * 60 * 1000;
const DOCUMENT_CACHE_ENTRIES = 1000;

/** Rejects a malformed `pluginRuntime.oauthProvider.registration` at startup. */
export function validateRegistrationConfig(registration: unknown): void {
  if (registration === undefined) {
    return;
  }
  const invalid = (message: string) => new AuthFnConfigError(`pluginRuntime.oauthProvider.registration ${message}`);
  if (!isPlainObject(registration)) {
    throw invalid('must be an object');
  }
  const { clientStore, rateLimit, resolveClientIp, fetch: fetchImpl } = registration as OAuthClientRegistrationConfig;
  for (const name of ['dynamic', 'metadataDocuments'] as const) {
    if (registration[name] !== undefined && typeof registration[name] !== 'boolean') {
      throw invalid(`${name} must be a boolean`);
    }
  }
  if (clientStore !== undefined && (typeof clientStore !== 'object' || clientStore === null ||
    typeof clientStore.create !== 'function' || typeof clientStore.find !== 'function')) {
    throw invalid('clientStore must provide create and find methods');
  }
  if ((resolveClientIp !== undefined && typeof resolveClientIp !== 'function') ||
    (fetchImpl !== undefined && typeof fetchImpl !== 'function')) {
    throw invalid('resolveClientIp and fetch must be functions');
  }
  // A public host name can resolve to a private address, so the default
  // fetch could reach internal services: the host must choose the egress.
  if (registration.metadataDocuments === true && fetchImpl === undefined) {
    throw invalid('metadataDocuments requires fetch, one that cannot reach private or internal addresses');
  }
  validateRedirectPolicy('redirectPolicy', registration.redirectPolicy, ['allowLocalhostLoopback', 'allowedNativeSchemes'], invalid);
  validateRedirectPolicy('documentRedirectPolicy', registration.documentRedirectPolicy, ['allowLocalhostLoopback'], invalid);
  if (rateLimit !== undefined && (!isPlainObject(rateLimit) || !Object.entries(rateLimit).every(([name, value]) =>
    ['perIp', 'global', 'windowSeconds'].includes(name) &&
    (value === undefined || (typeof value === 'number' && Number.isSafeInteger(value) && value > 0))))) {
    throw invalid('rateLimit takes positive integers perIp, global and windowSeconds');
  }
}

/**
 * A redirect policy takes only its `options`: a boolean
 * `allowLocalhostLoopback` and, for dynamic registration, a list of native
 * scheme names, none of them a browser or web scheme.
 */
function validateRedirectPolicy(
  name: 'redirectPolicy' | 'documentRedirectPolicy',
  policy: unknown,
  options: string[],
  invalid: (message: string) => AuthFnConfigError
): void {
  if (policy === undefined) {
    return;
  }
  if (!isPlainObject(policy) || !Object.keys(policy).every((option) => options.includes(option))) {
    throw invalid(`${name} takes only ${options.join(' and ')}`);
  }
  const { allowLocalhostLoopback, allowedNativeSchemes } = policy;
  if (allowLocalhostLoopback !== undefined && typeof allowLocalhostLoopback !== 'boolean') {
    throw invalid(`${name}.allowLocalhostLoopback must be a boolean`);
  }
  if (allowedNativeSchemes !== undefined &&
    (!Array.isArray(allowedNativeSchemes) || !allowedNativeSchemes.every(isNativeSchemeName))) {
    throw invalid(
      'redirectPolicy.allowedNativeSchemes must list lowercase URI scheme names without ":" that are not ' +
      'browser or web schemes such as http, https, javascript, data, file or blob'
    );
  }
}

function limitsOf(registration: OAuthClientRegistrationConfig | undefined): RegistrationLimits {
  return { ...DEFAULT_LIMITS, ...Object.fromEntries(Object.entries(registration?.rateLimit ?? {}).filter(([, value]) => value !== undefined)) };
}

async function clientIp(runtime: OAuthProviderRuntime, request: Request): Promise<string | undefined> {
  const resolve = runtime.config.registration?.resolveClientIp ?? runtime.ctx.config.rateLimit?.resolveClientIp;
  const ip = (await resolve?.(request))?.trim();
  return ip || undefined;
}

/** Admits one registration event or throws a 429 `temporarily_unavailable`. */
async function admit(runtime: OAuthProviderRuntime, request: Request, kind: RegistrationEventKind): Promise<void> {
  const result = await admitRegistrationEvent(runtime.store, {
    kind,
    ip: await clientIp(runtime, request),
    now: runtime.now(),
    limits: limitsOf(runtime.config.registration)
  });
  if (!result.admitted) {
    throw new OAuthError('temporarily_unavailable', 'Too many client registrations; try again later', 429, {
      'retry-after': String(result.retryAfterSeconds)
    });
  }
}

/** The client metadata of a document that names `clientId` and passes the registration rules. */
function readDocumentMetadata(runtime: OAuthProviderRuntime, clientId: string, document: unknown) {
  if (!isPlainObject(document) || document.client_id !== clientId) {
    return undefined;
  }
  try {
    return readPublicClientMetadata(document, 'document', redirectPolicyOf(runtime.config.registration, clientId));
  } catch {
    return undefined;
  }
}

function publicClient(clientId: string, name: string | null | undefined, redirectUris: string[]): OAuthProviderClient {
  return { clientId, name: name ?? clientId, redirectUris, trusted: false, tokenEndpointAuthMethod: 'none' };
}

/**
 * Extends `resolveClient` with self-registered clients. A configured client
 * always wins. A `client_id` with the registration prefix is looked up in
 * storage (also after `dynamic` is turned off, which only stops new
 * registrations); of its redirect URIs, an `http://localhost` or native
 * scheme one is kept only while `redirectPolicy` still allows it. With
 * `metadataDocuments`, an `https` URL `client_id` is resolved from the
 * document it serves: the document must name that exact URL as its
 * `client_id` and pass the public client rules, with
 * `documentRedirectPolicy` deciding whether an `http://localhost` redirect
 * URI is accepted and, on every resolution, still kept.
 *
 * The first fetch of an unknown `client_id` counts toward the registration
 * rate limit, and its usable document is stored. A known client is refetched
 * at most once per 5 minutes across all instances, outside that limit, so
 * flooding refuses only new clients and known clients still pick up changed
 * documents. When its host gives no usable answer (network error, timeout,
 * 5xx, 408 or 429), a known client keeps its stored document; any other
 * answer that is not a usable document makes it unknown and drops the row.
 * Only the request holding the current refetch claim stores or drops a
 * result: one that stalled past its claim changes nothing and serves what
 * the newer claim stored.
 */
export function withClientRegistration(runtime: OAuthProviderRuntime): OAuthProviderRuntime {
  const documents = new Map<string, { client: OAuthProviderClient; expiresAt: number }>();
  const pending = new Map<string, Promise<OAuthProviderClient | undefined>>();
  const fetchImpl = runtime.config.registration?.fetch;
  const fetchDocument = (clientId: string): Promise<MetadataDocumentFetch> =>
    fetchImpl ? fetchMetadataDocument(fetchImpl, clientId) : Promise.resolve({ status: 'unavailable' });

  const resolveDocumentClient = (clientId: string, request: Request) => {
    const cached = documents.get(clientId);
    if (cached && cached.expiresAt > runtime.now().getTime()) {
      return Promise.resolve(cached.client);
    }
    // Concurrent requests for one document share a single load.
    let loading = pending.get(clientId);
    if (!loading) {
      loading = loadDocumentClient(clientId, request).finally(() => pending.delete(clientId));
      pending.set(clientId, loading);
    }
    return loading;
  };

  const remember = (clientId: string, client: OAuthProviderClient, expiresAt: number) => {
    if (documents.size >= DOCUMENT_CACHE_ENTRIES) {
      documents.delete(documents.keys().next().value!);
    }
    documents.set(clientId, { client, expiresAt });
    return client;
  };

  /**
   * Serves a stored document until the refetch claim it carries runs out
   * (at least for a second), or nothing when the client was dropped.
   */
  const serveStored = (stored: DocumentClientRecord | null) => {
    if (!stored) {
      return undefined;
    }
    const expiresAt = Math.max(documentClaimTime(stored.claimId) + DOCUMENT_CACHE_MS, runtime.now().getTime() + 1000);
    return remember(stored.id, publicClient(stored.id, stored.name, stored.redirectUris), expiresAt);
  };

  /** The client with only the redirect URIs its policy allows now; the opt-in forms can have been turned off. */
  const withAllowedRedirects = (client: OAuthProviderClient): OAuthProviderClient => {
    const policy = redirectPolicyOf(runtime.config.registration, client.clientId);
    return { ...client, redirectUris: client.redirectUris.filter((uri) => allowsStoredRedirectUri(uri, policy)) };
  };

  const loadDocumentClient = async (clientId: string, request: Request) => {
    documents.delete(clientId);
    const stored = await findDocumentClient(runtime.store, clientId);
    return stored ? loadKnownClient(stored) : loadNewClient(clientId, request);
  };

  const loadKnownClient = async (stored: DocumentClientRecord) => {
    const clientId = stored.id;
    const now = runtime.now();
    // Another request claimed the refetch within 5 minutes: use the stored
    // document until that claim runs out.
    const claimId = documentClaimTime(stored.claimId) + DOCUMENT_CACHE_MS > now.getTime()
      ? undefined
      : await claimDocumentRefetch(runtime.store, clientId, now, DOCUMENT_CACHE_MS);
    if (!claimId) {
      return serveStored(stored);
    }
    const fetched = await fetchDocument(clientId);
    if (fetched.status === 'unavailable') {
      // Keep the stored document, as stored now: a later claim may have replaced it.
      return serveStored(await findDocumentClient(runtime.store, clientId));
    }
    const metadata = fetched.status === 'ok' ? readDocumentMetadata(runtime, clientId, fetched.document) : undefined;
    // Only the current claim holder stores its result; a superseded refetch
    // serves whatever the newer claim left.
    return serveStored(await applyDocumentRefetch(runtime.store, clientId, claimId, metadata
      ? { name: metadata.name ?? null, redirectUris: metadata.redirectUris, fetchedAt: now }
      : null));
  };

  const loadNewClient = async (clientId: string, request: Request) => {
    await admit(runtime, request, 'document');
    const now = runtime.now();
    const fetched = await fetchDocument(clientId);
    const metadata = fetched.status === 'ok' ? readDocumentMetadata(runtime, clientId, fetched.document) : undefined;
    if (!metadata) {
      return undefined;
    }
    // A concurrent first fetch may have stored the client already; its row is served.
    return serveStored(await createDocumentClient(runtime.store, {
      id: clientId,
      name: metadata.name ?? null,
      redirectUris: metadata.redirectUris,
      fetchedAt: now,
      // This fetch is the client's refetch for the next 5 minutes.
      claimId: documentClaimId(now)
    }));
  };

  return {
    ...runtime,
    resolveClient: async (clientId, request) => {
      const configured = runtime.findClient(clientId);
      if (configured) {
        return configured;
      }
      if (clientId.startsWith(`${REGISTERED_CLIENT_ID_PREFIX}_`)) {
        const clientStore = runtime.config.registration?.clientStore;
        if (clientStore) {
          if (!REGISTERED_CLIENT_ID_PATTERN.test(clientId)) return undefined;
          const shared = await awaitRegisteredClientStore(async () => {
            try {
              return await clientStore.find(clientId);
            } catch (error) {
              if (error instanceof InvalidRegisteredClientError) return undefined;
              throw error;
            }
          });
          // Only confirmed absence permits a lookup in the legacy table.
          if (shared !== null) {
            return isStoredRegisteredClient(shared, clientId)
              ? withAllowedRedirects(publicClient(clientId, shared.name, shared.redirectUris))
              : undefined;
          }
        }
        const record = await findRegisteredClient(runtime.store, clientId);
        return record ? withAllowedRedirects(publicClient(record.id, record.name, record.redirectUris)) : undefined;
      }
      if (runtime.config.registration?.metadataDocuments && fetchImpl && isMetadataDocumentClientId(clientId)) {
        const client = await resolveDocumentClient(clientId, request);
        return client && withAllowedRedirects(client);
      }
      return undefined;
    }
  };
}

function invalidBody(description: string): OAuthError {
  return new OAuthError('invalid_client_metadata', description);
}

async function readRegistrationRequest(request: Request): Promise<unknown> {
  const contentType = request.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
  if (contentType !== 'application/json') {
    throw invalidBody('Request body must be application/json');
  }
  if (!request.body || declaresMoreThan(request.headers, MAX_REGISTRATION_BODY_BYTES)) {
    throw invalidBody('Request body must be a JSON object of at most 64 KB');
  }
  try {
    // The deadline bounds how long a request can hold its handler before
    // admission, however slowly it uploads.
    const parsed = await readCappedJson(request.body.getReader(), MAX_REGISTRATION_BODY_BYTES, REGISTRATION_BODY_TIMEOUT_MS);
    if (parsed) {
      return parsed.value;
    }
  } catch (error) {
    if (error instanceof BodyTimeoutError) {
      throw invalidBody('Request body must arrive within 5 seconds');
    }
    // Invalid UTF-8 or JSON.
  }
  throw invalidBody('Request body must be a JSON object of at most 64 KB');
}

/**
 * RFC 7591 dynamic client registration, when `registration.dynamic` is on.
 * Registers a public client (`token_endpoint_auth_method: none`, no secret)
 * and answers 201 with its metadata. Rate-limited per IP and overall; the
 * body must arrive within 5 seconds.
 * RFC 7592 client management is not offered.
 */
export function createRegistrationRoutes(runtime: OAuthProviderRuntime): Route[] {
  if (!runtime.config.registration?.dynamic) {
    return [];
  }
  return [{
    method: 'POST',
    path: OAUTH_REGISTRATION_PATH,
    meta: createAuthFnRouteMeta('oauthRegister', 'OAuth 2.0 dynamic client registration', { mode: 'none' }),
    handler: (request) => handleOAuth(async () => {
      const metadata = readPublicClientMetadata(
        await readRegistrationRequest(request),
        'registration',
        runtime.config.registration?.redirectPolicy
      );
      await admit(runtime, request, 'register');
      const now = runtime.now();
      const record = await insertRegisteredClient(runtime.store, { ...metadata, now }, runtime.config.registration?.clientStore);
      return oauthJson({
        client_id: record.id,
        client_id_issued_at: Math.floor(now.getTime() / 1000),
        ...(metadata.name === undefined ? {} : { client_name: metadata.name }),
        redirect_uris: record.redirectUris,
        token_endpoint_auth_method: 'none',
        grant_types: SUPPORTED_GRANT_TYPES,
        response_types: ['code']
      }, 201);
    })
  }];
}
