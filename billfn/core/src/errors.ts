import {
  createErrorRegistry,
  createTypedError,
  SuperfunctionError,
  type ErrorRegistry
} from '@superfunctions/errors';

const definitions = [
  {
    code: 'BILLFN_VALIDATION_ERROR',
    httpStatus: 400,
    retryable: false
  },
  {
    code: 'BILLFN_INVALID_REQUEST',
    httpStatus: 400,
    retryable: false
  },
  {
    code: 'BILLFN_NOT_FOUND',
    httpStatus: 404,
    retryable: false
  },
  {
    code: 'BILLFN_CONFLICT',
    httpStatus: 409,
    retryable: false
  },
  {
    code: 'BILLFN_CHECKOUT_NOT_AVAILABLE',
    httpStatus: 409,
    retryable: false
  },
  {
    code: 'BILLFN_UNAUTHENTICATED',
    httpStatus: 401,
    retryable: false
  },
  {
    code: 'BILLFN_UNAUTHORIZED',
    httpStatus: 403,
    retryable: false
  },
  {
    code: 'BILLFN_PROVIDER_ERROR',
    httpStatus: 502,
    retryable: true
  },
  {
    code: 'BILLFN_PROVIDER_UNSUPPORTED',
    httpStatus: 501,
    retryable: false
  },
  {
    code: 'BILLFN_WEBHOOK_SIGNATURE_INVALID',
    httpStatus: 401,
    retryable: false
  },
  {
    code: 'BILLFN_SUBSCRIPTION_INACTIVE',
    httpStatus: 402,
    retryable: false
  },
  {
    code: 'BILLFN_QUOTA_EXCEEDED',
    httpStatus: 403,
    retryable: false
  },
  {
    code: 'BILLFN_FEATURE_UNAVAILABLE',
    httpStatus: 403,
    retryable: false
  },
  {
    code: 'BILLFN_PRICE_NOT_ELIGIBLE',
    httpStatus: 403,
    retryable: false
  },
  {
    code: 'BILLFN_CATALOG_PRICE_NOT_FOUND',
    httpStatus: 404,
    retryable: false
  },
  {
    code: 'BILLFN_REGION_UNAVAILABLE',
    httpStatus: 503,
    retryable: true
  },
  {
    // Not retryable as sent: the retry must pass `details.idempotencyKey`.
    code: 'BILLFN_USAGE_RESULT_UNKNOWN',
    httpStatus: 500,
    retryable: false
  },
  {
    code: 'BILLFN_INTERNAL_ERROR',
    httpStatus: 500,
    retryable: false
  }
] as const;

export const billFnErrorRegistry: ErrorRegistry = createErrorRegistry([...definitions]);

export function createBillFnError(input: {
  code: (typeof definitions)[number]['code'];
  message?: string;
  details?: Record<string, unknown>;
  /** Overrides the code's registered retryability for an error a retry recovers from. */
  retryable?: boolean;
}): SuperfunctionError {
  const error = createTypedError({
    code: input.code,
    message: input.message,
    details: input.details,
    registry: billFnErrorRegistry
  });
  if (input.retryable === undefined || input.retryable === error.retryable) {
    return error;
  }
  return new SuperfunctionError({
    code: error.code,
    message: error.message,
    status: error.status,
    retryable: input.retryable,
    details: error.details
  });
}
