import { createBillFnError } from './errors.js';
import type { BillFnConfig } from './types.js';

type ReturnUrlField = 'returnUrl' | 'successUrl' | 'cancelUrl';

function parseReturnUrl(value: unknown): URL | undefined {
  // Require an explicit scheme and authority without userinfo before the URL parser normalizes it.
  if (typeof value !== 'string' || !/^https?:\/\/[^/?#\\@\s]+(?:[/?#]|$)/i.test(value)) {
    return undefined;
  }
  try {
    return new URL(value);
  } catch {
    return undefined;
  }
}

function isLoopback(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '[::1]' || /^127(?:\.\d{1,3}){3}$/.test(hostname);
}

function isAllowedReturnOrigin(origin: string, checkout: BillFnConfig['checkout']): boolean {
  const allowedOrigins = checkout?.allowedReturnOrigins;
  if (allowedOrigins === undefined) {
    return checkout?.allowAnyReturnUrl === true;
  }
  return Array.isArray(allowedOrigins) &&
    allowedOrigins.every((allowed) => typeof allowed === 'string') &&
    allowedOrigins.includes(origin);
}

export function checkoutReturnUrl(
  field: ReturnUrlField,
  value: unknown,
  checkout: BillFnConfig['checkout']
): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  const url = parseReturnUrl(value);
  if (
    url && !url.username && !url.password &&
    (url.protocol === 'https:' || (url.protocol === 'http:' && isLoopback(url.hostname))) &&
    isAllowedReturnOrigin(url.origin, checkout)
  ) {
    return url.href;
  }
  throw createBillFnError({
    code: 'BILLFN_INVALID_REQUEST',
    message: `${field} must be an absolute checkout URL with an allowed origin`,
    details: { field }
  });
}
