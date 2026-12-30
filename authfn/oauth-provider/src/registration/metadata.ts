import { OAuthError } from '../http.js';
import { hasRedirectUriShape, isAllowedRedirectUri, LOCALHOST_ORIGIN, MAX_REDIRECT_URI_LENGTH } from '../runtime.js';
import type { OAuthClientRegistrationConfig, OAuthDynamicRedirectPolicy } from '../types.js';
import { REGISTERED_CLIENT_ID_PREFIX } from './store.js';

/** The most redirect URIs one registered client may list. */
export const MAX_REGISTERED_REDIRECT_URIS = 10;
const MAX_CLIENT_NAME_LENGTH = 100;

export const SUPPORTED_GRANT_TYPES = ['authorization_code', 'refresh_token'];

/** What a self-registered public client is allowed to keep. */
export interface PublicClientMetadata {
  name?: string;
  redirectUris: string[];
}

/**
 * A redirect URI a self-registered client may use: one the configuration
 * would accept (visible ASCII, no fragment, no response parameter in the
 * query, origin written out) that is `https`, or `http` to `127.0.0.1` on any
 * port. With a `policy`, also the forms it allows: `http://localhost` and,
 * for dynamic registration only, allowlisted native app schemes.
 */
export function isRegistrableRedirectUri(value: unknown, policy?: OAuthDynamicRedirectPolicy): value is string {
  if (typeof value !== 'string' || value.length > MAX_REDIRECT_URI_LENGTH) {
    return false;
  }
  if (isAllowedRedirectUri(value)) {
    const url = new URL(value);
    if (url.protocol === 'https:' || (url.protocol === 'http:' && url.hostname === '127.0.0.1')) {
      return true;
    }
  }
  return policy !== undefined && (
    (policy.allowLocalhostLoopback === true && isLocalhostLoopbackUri(value)) ||
    isAllowlistedNativeUri(value, policy.allowedNativeSchemes)
  );
}

function isLocalhostLoopbackUri(value: string): boolean {
  return hasOptInUriSyntax(value) && LOCALHOST_ORIGIN.test(value) && new URL(value).hostname === 'localhost';
}

/** A `%` that does not start a two-digit hex escape. */
const INVALID_PERCENT_ESCAPE = /%(?![0-9a-f]{2})/i;

/**
 * Only characters RFC 3986 allows unencoded outside an IP literal and a
 * fragment: unreserved, `:/?@`, sub-delimiters and `%`. No `[`, `]`, `#`,
 * backslash, `|`, braces, quotes, `<`, `>`, `^` or backtick.
 */
const RFC3986_CHARACTERS = /^[a-z0-9\-._~:/?@!$&'()*+,;=%]+$/i;

/**
 * The general redirect URI rules, plus what the URL parser would otherwise
 * repair or pass through for an opt-in form: only RFC 3986 characters and no
 * invalid percent escape, so the stored text is a valid RFC 3986 URI.
 */
function hasOptInUriSyntax(value: string): boolean {
  return hasRedirectUriShape(value) && RFC3986_CHARACTERS.test(value) && !INVALID_PERCENT_ESCAPE.test(value);
}

/** An RFC 3986 scheme name, lowercase. */
const SCHEME_NAME = /^[a-z][a-z0-9+.-]*$/;

/**
 * Schemes a native allowlist may not name: the browser's own and web
 * schemes, script and data schemes, browser internal pages, and handlers of
 * other apps (mail, phone, Android intents).
 */
const BROWSER_SCHEMES = new Set([
  'http', 'https', 'ws', 'wss', 'ftp', 'file', 'data', 'javascript', 'vbscript', 'blob', 'about',
  'filesystem', 'view-source', 'resource', 'devtools', 'jar', 'wyciwyg', 'googlechromes', 'content',
  'isolated-app', 'mailto', 'tel', 'sms', 'urn'
]);

/**
 * Prefixes of handlers a browser routes to a website or an extension
 * (`navigator.registerProtocolHandler` and WebExtension `protocol_handlers`).
 */
const BROWSER_HANDLER_PREFIXES = ['web+', 'ext+'];

/**
 * Browser families whose schemes are refused by name and by `<name>-`
 * prefix, such as `chrome-extension`, `chrome-search`, `moz-extension` and
 * `microsoft-edge-holographic`.
 */
const BROWSER_SCHEME_FAMILIES = [
  'chrome', 'googlechrome', 'edge', 'microsoft-edge', 'ms-browser', 'moz', 'firefox', 'safari', 'x-safari',
  'webkit', 'opera', 'brave', 'vivaldi', 'samsunginternet', 'duckduckgo', 'yandexbrowser', 'ucbrowser', 'intent',
  'android'
];

/** A scheme an operator may allowlist for native app redirects. */
export function isNativeSchemeName(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 64 && SCHEME_NAME.test(value) && !BROWSER_SCHEMES.has(value) &&
    !BROWSER_HANDLER_PREFIXES.some((prefix) => value.startsWith(prefix)) &&
    !BROWSER_SCHEME_FAMILIES.some((family) => value === family || value.startsWith(`${family}-`));
}

/**
 * A plain host name: dot-separated labels of 1 to 63 letters, digits and
 * hyphens, none starting or ending with a hyphen. A last label that is a
 * number (decimal or `0x` hex) would make it an IPv4 address, so it is
 * refused.
 */
function isPlainHostName(value: string): boolean {
  const labels = value.split('.');
  return labels.every((label) => label.length > 0 && label.length <= 63 && /^[a-z0-9-]+$/i.test(label) &&
    !label.startsWith('-') && !label.endsWith('-')) &&
    !/^(?:\d+|0x[0-9a-f]*)$/i.test(labels.at(-1)!);
}

/**
 * `<scheme>:/path` or `<scheme>://host[/path]`, optionally with a query,
 * for a scheme the operator listed, written in that lowercase form. An
 * authority holds only a plain host name or nothing, so userinfo, a port, an
 * IP literal, percent-encoding and a backslash are refused.
 */
function isAllowlistedNativeUri(value: string, schemes: string[] | undefined): boolean {
  if (!Array.isArray(schemes) || !hasOptInUriSyntax(value)) {
    return false;
  }
  const colon = value.indexOf(':');
  const scheme = value.slice(0, colon);
  if (!schemes.includes(scheme) || !isNativeSchemeName(scheme)) {
    return false;
  }
  const rest = value.slice(colon + 1);
  if (!rest.startsWith('//')) {
    return rest.startsWith('/');
  }
  const authorityLength = rest.slice(2).search(/[/?]/);
  const authority = authorityLength === -1 ? rest.slice(2) : rest.slice(2, 2 + authorityLength);
  return authority.length === 0 ? rest.startsWith('///') : isPlainHostName(authority);
}

/**
 * Whether a stored redirect URI of a self-registered client is one
 * of the opt-in forms, usable only while the redirect policy allows it: an
 * `http://localhost` URI or any scheme other than `https` and `http`.
 */
export function isOptInRedirectForm(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol === 'http:') {
    return url.hostname === 'localhost';
  }
  return url.protocol !== 'https:';
}

/**
 * The redirect policy of a self-registered (not configured) client:
 * `redirectPolicy` for a dynamically registered one, otherwise
 * `documentRedirectPolicy` for the metadata document its `client_id` names,
 * of which only `allowLocalhostLoopback` counts: a host can replace the policy
 * after startup validated it, and native schemes are never for documents.
 */
export function redirectPolicyOf(
  registration: OAuthClientRegistrationConfig | undefined,
  clientId: string
): OAuthDynamicRedirectPolicy | undefined {
  return clientId.startsWith(`${REGISTERED_CLIENT_ID_PREFIX}_`)
    ? registration?.redirectPolicy
    : { allowLocalhostLoopback: registration?.documentRedirectPolicy?.allowLocalhostLoopback };
}

/**
 * Whether a self-registered client may still use a stored redirect
 * URI: any form registration accepts by default, or an opt-in form the
 * current `policy` allows.
 */
export function allowsStoredRedirectUri(value: string, policy: OAuthDynamicRedirectPolicy | undefined): boolean {
  return !isOptInRedirectForm(value) || isRegistrableRedirectUri(value, policy);
}

/** An object literal or parsed JSON object; not an array, class instance, `Date` or `Map`. */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value) as unknown;
  return prototype === Object.prototype || prototype === null;
}

function invalidMetadata(description: string): OAuthError {
  return new OAuthError('invalid_client_metadata', description);
}

export function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === 'string');
}

export function isPublicClientName(value: unknown): value is string {
  // Count code points so a character outside the BMP counts once.
  return typeof value === 'string' && value.trim().length > 0 &&
    [...value].length <= MAX_CLIENT_NAME_LENGTH && !/\p{Cc}/u.test(value);
}

function describeRegistrableForms(policy: OAuthDynamicRedirectPolicy | undefined): string {
  const forms = ['https', 'http://127.0.0.1'];
  if (policy?.allowLocalhostLoopback === true) {
    forms.push('http://localhost');
  }
  if ((policy?.allowedNativeSchemes?.length ?? 0) > 0) {
    forms.push('allowed native app scheme');
  }
  return forms.length === 2 ? forms.join(' or ') : `${forms.slice(0, -1).join(', ')} or ${forms.at(-1)}`;
}

/**
 * Validates client metadata (RFC 7591 2) for a public client: from a dynamic
 * registration request or a Client ID Metadata Document. Only
 * `token_endpoint_auth_method: none` is accepted, and nothing that carries a
 * secret. `grant_types` must include `authorization_code`; a registration
 * request may add only what this server supports, while a document, which
 * describes the client to every authorization server, may list other grants:
 * they are ignored and give the client nothing. A document that lists
 * `token_endpoint_auth_methods_supported` must include `none`. `response_types` may only
 * name what this server supports. Other metadata is ignored. `policy` is the
 * redirect policy of that `source`. Throws `invalid_redirect_uri` or
 * `invalid_client_metadata`.
 */
export function readPublicClientMetadata(
  body: unknown,
  source: 'registration' | 'document',
  policy: OAuthDynamicRedirectPolicy | undefined
): PublicClientMetadata {
  if (!isPlainObject(body)) {
    throw invalidMetadata('Client metadata must be a JSON object');
  }
  const method = body.token_endpoint_auth_method;
  if ((method !== undefined && method !== 'none') || 'client_secret' in body || 'client_secret_expires_at' in body) {
    throw invalidMetadata('Only public clients (token_endpoint_auth_method none, no client secret) can register');
  }
  const methods = body.token_endpoint_auth_methods_supported;
  if (source === 'document' && methods !== undefined && !(isStringArray(methods) && methods.includes('none'))) {
    throw invalidMetadata('token_endpoint_auth_methods_supported must include none');
  }

  const redirectUris = body.redirect_uris;
  if (!isStringArray(redirectUris) || redirectUris.length === 0 ||
    redirectUris.length > MAX_REGISTERED_REDIRECT_URIS ||
    !redirectUris.every((uri) => isRegistrableRedirectUri(uri, policy))) {
    throw new OAuthError(
      'invalid_redirect_uri',
      `redirect_uris must list 1 to ${MAX_REGISTERED_REDIRECT_URIS} ${describeRegistrableForms(policy)} URIs without a fragment`
    );
  }

  const grantTypes = body.grant_types;
  if (grantTypes !== undefined && (!isStringArray(grantTypes) || !grantTypes.includes('authorization_code') ||
    (source === 'registration' && !grantTypes.every((grant) => SUPPORTED_GRANT_TYPES.includes(grant))))) {
    throw invalidMetadata('grant_types must include authorization_code and may add only refresh_token');
  }
  const responseTypes = body.response_types;
  if (responseTypes !== undefined &&
    (!isStringArray(responseTypes) || responseTypes.length === 0 || !responseTypes.every((type) => type === 'code'))) {
    throw invalidMetadata('response_types may only be code');
  }

  const name = body.client_name;
  if (name !== undefined && !isPublicClientName(name)) {
    throw invalidMetadata(`client_name must be 1 to ${MAX_CLIENT_NAME_LENGTH} characters without control characters`);
  }

  return { ...(name === undefined ? {} : { name }), redirectUris: [...new Set(redirectUris)] };
}
