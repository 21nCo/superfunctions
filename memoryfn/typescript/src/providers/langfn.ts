const REQUEST_TIMEOUT_MS = 600_000;
const MAX_ATTEMPTS = 3;
const MAX_RETRY_AFTER_SECONDS = 60;
const CONNECTION_ERROR = 'MEMORY_OPENAI_CONNECTION_ERROR';

function openAIRetryAfter(headers: Headers): number | undefined {
  const milliseconds = Number(headers.get('retry-after-ms')?.trim() || NaN);
  const retryAfter = headers.get('retry-after')?.trim();
  let seconds = milliseconds / 1_000;
  if ((!Number.isFinite(seconds) || seconds === 0) && retryAfter) {
    seconds = Number(retryAfter);
    if (!Number.isFinite(seconds)) seconds = (Date.parse(retryAfter) - Date.now()) / 1_000;
  }
  return seconds > 0 && seconds < MAX_RETRY_AFTER_SECONDS ? seconds : undefined;
}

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
  let attempt = 0;
  const result = await retryAsync<{ value: T } | { error: unknown }>(async () => {
    attempt += 1;
    // Each attempt has its own response state, including when callers share a provider.
    let response: Response | undefined;
    let retryVetoed = false;
    const fetchImpl: typeof fetch = async (input, init) => {
      try {
        response = await globalThis.fetch(input, init);
      } catch (cause) {
        if (init?.signal?.aborted) throw init.signal.reason;
        if (cause instanceof LangFnError) throw cause;
        throw connectionError(cause);
      }
      const { status } = response;
      retryVetoed = !response.ok && response.headers.get('x-should-retry') === 'false';
      if (!retryVetoed && attempt < MAX_ATTEMPTS && (status === 408 || status === 409 || status === 429 || (status >= 500 && status < 600))) {
        // Retry from the headers. LangFn reads and classifies the final response as usual.
        void response.body?.cancel().catch(() => {});
        throw new RateLimitError(`Retrying OpenAI request after HTTP ${status}`, {
          provider: 'openai',
          metadata: { status },
          retryAfter: openAIRetryAfter(response.headers),
        });
      }
      return response;
    };
    try {
      return { value: await request(fetchImpl) };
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
      if (error instanceof LangFnError && typeof error.metadata.status === 'number') {
        Object.assign(error, { status: error.metadata.status });
      }
      // A classified error may have a retryable code even when the provider vetoes a retry.
      if (retryVetoed) return { error };
      throw error;
    }
  }, {
    maxAttempts: MAX_ATTEMPTS,
    retryOnCodes: ['PROVIDER_RATE_LIMIT', 'PROVIDER_TIMEOUT', CONNECTION_ERROR],
  });
  if ('error' in result) throw result.error;
  return result.value;
}
