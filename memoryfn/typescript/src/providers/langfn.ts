const REQUEST_TIMEOUT_MS = 600_000;
const MAX_RETRY_AFTER_SECONDS = 60;
const CONNECTION_ERROR = 'MEMORY_OPENAI_CONNECTION_ERROR';
const RETRYABLE_HTTP_ERROR = 'MEMORY_OPENAI_RETRYABLE_HTTP_ERROR';

export function openAIRequestOptions(apiKey: string) {
  if (typeof window !== 'undefined' && typeof window.document !== 'undefined' && typeof navigator !== 'undefined') {
    throw new Error('MemoryFn OpenAI providers cannot run in a browser. Configure them on the server to protect your API key.');
  }
  const env = typeof process === 'undefined' ? undefined : process.env;
  return {
    apiKey,
    baseUrl: env?.OPENAI_BASE_URL?.trim() || undefined,
    organization: env?.OPENAI_ORG_ID?.trim(),
    project: env?.OPENAI_PROJECT_ID?.trim(),
    timeout: REQUEST_TIMEOUT_MS,
  };
}

export async function requestOpenAI<T>(request: (fetchImpl: typeof fetch) => Promise<T>): Promise<T> {
  const { LangFnError, ProviderError, RateLimitError, utils: { retryAsync } } = await import('langfn');
  const connectionError = (cause: unknown) =>
    new LangFnError('OpenAI connection failed', { code: CONNECTION_ERROR, provider: 'openai', cause });
  try {
    return await retryAsync(async () => {
      // Each attempt has its own response state, including when callers share a provider.
      let response: Response | undefined;
      const fetchImpl: typeof fetch = async (input, init) => {
        try {
          response = await globalThis.fetch(input, init);
          return response;
        } catch (cause) {
          if (init?.signal?.aborted) throw init.signal.reason;
          if (cause instanceof LangFnError) throw cause;
          throw connectionError(cause);
        }
      };
      try {
        return await request(fetchImpl);
      } catch (cause) {
        let error = cause;
        // LangFn reads error bodies before classifying HTTP failures. Keep the status if that read fails.
        if (response && !response.ok && (!(error instanceof LangFnError) || error.metadata.status !== response.status)) {
          const { status } = response;
          error = new ProviderError(`OpenAI request failed (${status})`, { provider: 'openai', metadata: { status }, cause });
        } else if (response?.ok && error instanceof TypeError) {
          // Fetch surfaces an interrupted response body as a TypeError.
          error = connectionError(cause);
        }
        if (!(error instanceof LangFnError)) throw error;
        const { status } = error.metadata;
        if (typeof status !== 'number') throw error;
        const httpError = Object.assign(error, { status });
        const useBackoffForRateLimit = status === 429 && (
          !(error instanceof RateLimitError) || (error.retryAfter ?? 0) >= MAX_RETRY_AFTER_SECONDS
        );
        // This wrapper gets LangFn's normal backoff and keeps the original error for the caller.
        if (useBackoffForRateLimit || status === 408 || status === 409 || (status >= 500 && status < 600)) {
          throw new LangFnError(error.message, { code: RETRYABLE_HTTP_ERROR, cause: httpError });
        }
        throw httpError;
      }
    }, {
      maxAttempts: 3,
      retryOnCodes: ['PROVIDER_RATE_LIMIT', 'PROVIDER_TIMEOUT', CONNECTION_ERROR, RETRYABLE_HTTP_ERROR],
    });
  } catch (error) {
    if (error instanceof LangFnError && error.code === RETRYABLE_HTTP_ERROR) throw error.cause;
    throw error;
  }
}
