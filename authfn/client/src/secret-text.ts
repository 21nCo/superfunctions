/**
 * Checks for text that repeats a secret, shared by the sensitive request
 * path and the browser handoff.
 */

/** A reported value may not repeat this many consecutive characters of a secret. */
export const SECRET_WINDOW = 8;

/** A check a reported value must pass: a pattern it matches or a predicate. */
export type TextCheck = RegExp | ((value: string) => boolean);

/** `value` when it is a string that passes `check` and shares no text with `secrets`. */
export function safeText(value: unknown, check: TextCheck, secrets: readonly string[]): string | undefined {
  if (typeof value !== 'string' || !(typeof check === 'function' ? check(value) : check.test(value))) {
    return undefined;
  }
  return secrets.some((secret) => sharesText(value, secret)) ? undefined : value;
}

export const ERROR_CODE_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/;

/** Fixed error codes shared by sensitive requests and their transport. */
const SHARED_ERROR_CODES: readonly string[] = [
  'AUTHFN_NETWORK_ERROR',
  'AUTHFN_INTERNAL_ERROR',
  'AUTHFN_REDIRECT_REQUIRES_NAVIGATION',
  'AUTHFN_REGION_MISMATCH',
  'AUTHFN_RATE_LIMITED',
  'AUTHFN_VALIDATION_ERROR'
];

export const SOCIAL_HANDOFF_ERROR_CODES: readonly string[] = [
  'AUTHFN_OAUTH_CALLBACK_FAILED',
  'AUTHFN_ACCOUNT_ALREADY_EXISTS',
  'AUTHFN_OAUTH_STATE_INVALID',
  'AUTHFN_OAUTH_STATE_REPLAYED',
  'AUTHFN_OAUTH_CALLBACK_INVALID'
];

/** Preserve this operation's fixed codes even when they overlap a secret. */
export function safeErrorCode(
  value: unknown,
  secrets: readonly string[],
  operationCodes: readonly string[] = []
): string | undefined {
  return typeof value === 'string' && (SHARED_ERROR_CODES.includes(value) || operationCodes.includes(value))
    ? value
    : safeText(value, ERROR_CODE_PATTERN, secrets);
}

/**
 * Whether `value` contains `secret`, or any run of `SECRET_WINDOW` of its
 * characters, as written or percent-decoded up to `DECODE_PASSES` times.
 * URL parameters can also encode spaces as '+' at any of those layers.
 */
export function sharesText(value: string, secret: string, formEncoded = false): boolean {
  const percentForms = decodedForms(value);
  const forms = formEncoded ? percentForms.flatMap((form) => {
    if (!form.includes('+')) return [form];
    const withSpaces = form.replaceAll('+', ' ');
    // Form decoding replaces '+' before decoding %2B into a literal plus.
    return [form, ...decodedForms(withSpaces)];
  }) : percentForms;
  if (secret.length <= SECRET_WINDOW) {
    return secret.length > 0 && forms.some((form) => form.includes(secret));
  }
  for (let index = 0; index + SECRET_WINDOW <= secret.length; index += 1) {
    const run = secret.slice(index, index + SECRET_WINDOW);
    if (forms.some((form) => form.includes(run))) {
      return true;
    }
  }
  return false;
}

const DECODE_PASSES = 3;

/** Leaves malformed escapes alone, replaces invalid UTF-8 with U+FFFD, and preserves U+FEFF. */
function decodePercentEscapes(value: string): string {
  return value.replace(/(?:%[0-9A-Fa-f]{2})+/g, (escapes) => new TextDecoder('utf-8', { ignoreBOM: true }).decode(
    Uint8Array.from(escapes.slice(1).split('%'), (hex) => Number.parseInt(hex, 16))
  ));
}

/** `value` and its percent-decoded forms, until decoding changes nothing. */
function decodedForms(value: string): string[] {
  const forms = [value];
  for (let pass = 0; pass < DECODE_PASSES; pass += 1) {
    const decoded = decodePercentEscapes(forms[pass]!);
    if (decoded === forms[pass]) {
      break;
    }
    forms.push(decoded);
  }
  return forms;
}

/** Whether `value` still holds percent escapes after `DECODE_PASSES`, so `sharesText` cannot clear it. */
export function outlastsDecoding(value: string): boolean {
  return /%[0-9A-Fa-f]{2}/.test(decodedForms(value).at(-1)!);
}

/**
 * Whether any string in `value`, keys included, at any depth, shares text
 * with `secrets`. A value that cannot be walked counts as sharing.
 */
export function repeatsSecret(value: unknown, secrets: readonly string[]): boolean {
  const seen = new Set<object>();
  const visit = (current: unknown): boolean => {
    if (typeof current === 'string') {
      return secrets.some((secret) => sharesText(current, secret));
    }
    if (!current || typeof current !== 'object' || seen.has(current)) {
      return false;
    }
    seen.add(current);
    return Object.entries(current).some(([key, item]) => visit(key) || visit(item));
  };
  try {
    return visit(value);
  } catch {
    return true;
  }
}

/** Every non-empty string value in a JSON request body. */
export function collectBodyStrings(body: unknown, found: string[] = []): string[] {
  if (typeof body === 'string') {
    if (body.length > 0) {
      found.push(body);
    }
  } else if (body && typeof body === 'object') {
    for (const value of Object.values(body)) {
      collectBodyStrings(value, found);
    }
  }
  return found;
}
