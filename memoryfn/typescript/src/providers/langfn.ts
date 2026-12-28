const REQUEST_TIMEOUT_MS = 600_000;
const CONNECTION_ERROR = 'MEMORY_OPENAI_CONNECTION_ERROR';
const RETRYABLE_HTTP_ERROR = 'MEMORY_OPENAI_RETRYABLE_HTTP_ERROR';

export function openAIRequestOptions(apiKey: string) {
  const env = typeof process === 'undefined' ? undefined : process.env;
  return {
    apiKey,
    baseUrl: env?.OPENAI_BASE_URL || undefined,
    organization: env?.OPENAI_ORG_ID,
    project: env?.OPENAI_PROJECT_ID,
    timeout: REQUEST_TIMEOUT_MS,
    fetchImpl: fetchOpenAI,
  };
}

const fetchOpenAI: typeof fetch = async (input, init) => {
  try {
    return await globalThis.fetch(input, init);
  } catch (cause) {
    if (init?.signal?.aborted) throw init.signal.reason;
    const { LangFnError } = await import('langfn');
    if (cause instanceof LangFnError) throw cause;
    throw new LangFnError('OpenAI connection failed', { code: CONNECTION_ERROR, provider: 'openai', cause });
  }
};

export async function requestOpenAI<T>(request: () => Promise<T>): Promise<T> {
  const { LangFnError, utils: { retryAsync } } = await import('langfn');
  try {
    return await retryAsync(async () => {
      try {
        return await request();
      } catch (error) {
        if (!(error instanceof LangFnError)) throw error;
        const { status } = error.metadata;
        if (typeof status !== 'number') throw error;
        const httpError = Object.assign(error, { status });
        // LangFn uses the same provider error code for retryable and terminal statuses.
        if (status === 408 || status === 409 || (status >= 500 && status < 600)) {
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
