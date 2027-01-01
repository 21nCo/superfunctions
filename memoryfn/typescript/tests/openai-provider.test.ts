import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LangFnError, ProviderError } from 'langfn';
import { OpenAILLM } from '../src/providers/llm/openai';
import { OpenAIEmbedder, OPENAI_EMBEDDING_REQUEST_TOKENS } from '../src/providers/embed/openai';
import { memoryfn, MemoryFn, MemoryStorageAdapter } from '../src';

const createCompletion = vi.fn();
const createEmbedding = vi.fn();
const openAIEnv = {
  OPENAI_BASE_URL: 'https://test-openai.example/v1/',
  OPENAI_ORG_ID: 'test-organization',
  OPENAI_PROJECT_ID: 'test-project',
};
const fetchProvider = vi.fn<typeof fetch>(async (input, init) => {
  const path = new URL(String(input)).pathname;
  const body = JSON.parse(String(init?.body));
  let answer: unknown;
  switch (path) {
    case '/v1/chat/completions': answer = await createCompletion(body); break;
    case '/v1/embeddings': answer = await createEmbedding(body); break;
    default: throw new ProviderError(`Unexpected OpenAI route: ${path}`);
  }
  return answer instanceof Response ? answer : Response.json(answer);
});

beforeEach(() => {
  for (const name of Object.keys(openAIEnv)) vi.stubEnv(name, undefined);
  fetchProvider.mockClear();
  vi.stubGlobal('fetch', fetchProvider);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('OpenAILLM structured output', () => {
  beforeEach(() => {
    createCompletion.mockReset();
    createCompletion.mockResolvedValue({ choices: [{ message: { content: '{"value":"ok"}' } }] });
  });

  it('passes the caller schema through the OpenAI json_schema contract', async () => {
    const schema = {
      type: 'object',
      properties: { value: { type: 'string' } },
      required: ['value'],
      additionalProperties: false,
    };
    const llm = new OpenAILLM({ apiKey: 'test-key' });

    await expect(llm.generateJSON('Return a value.', schema)).resolves.toEqual({ value: 'ok' });
    expect(createCompletion).toHaveBeenCalledWith(expect.objectContaining({
      response_format: {
        type: 'json_schema',
        json_schema: { name: 'memoryfn_output', strict: true, schema },
      },
    }));
  });
});

describe('OpenAIEmbedder batching', () => {
  beforeEach(() => createEmbedding.mockReset());

  it('batches within provider limits and restores response index order', async () => {
    createEmbedding
      .mockResolvedValueOnce({ data: [
        { index: 1, embedding: [2] },
        { index: 0, embedding: [1] },
      ] })
      .mockResolvedValueOnce({ data: [{ index: 0, embedding: [3] }] });

    const embedder = new OpenAIEmbedder({ apiKey: 'test-key', batchSize: 2 });
    await expect(embedder.embedBatch(['one', 'two', 'three'])).resolves.toEqual([[1], [2], [3]]);
    expect(createEmbedding).toHaveBeenCalledTimes(2);
  });

  it('rejects incomplete provider response indices', async () => {
    createEmbedding.mockResolvedValue({ data: [{ index: 1, embedding: [2] }] });
    const embedder = new OpenAIEmbedder({ apiKey: 'test-key', batchSize: 2 });
    await expect(embedder.embedBatch(['one', 'two'])).rejects.toThrow('MEMORY_EMBEDDING_RESPONSE_MISMATCH');
  });
});

describe('OpenAIEmbedder request token budget', () => {
  /** Answers every request with [1, n] for the n-th input of the whole run, so order is visible. */
  const answer = () => {
    let next = 0;
    return async ({ input }: { input: string | string[] }) => ({
      data: (Array.isArray(input) ? input : [input]).map((_, index) => ({ index, embedding: [1, ++next] })),
    });
  };
  beforeEach(() => {
    createEmbedding.mockReset();
    createEmbedding.mockImplementation(answer());
  });

  it('splits requests by the UTF-8 bytes of their inputs and keeps the input order', async () => {
    const embedder = new OpenAIEmbedder({ apiKey: 'test-key' });
    // 100,000 two-byte characters are 200,000 bytes: two of them pass the 300,000-token budget.
    const texts = ['\u00e9'.repeat(100_000), 'a'.repeat(100_000), 'b'.repeat(150_000), 'c', 'd'.repeat(OPENAI_EMBEDDING_REQUEST_TOKENS + 1)];
    await expect(embedder.embedBatch(texts)).resolves.toEqual([[1, 1], [1, 2], [1, 3], [1, 4], [1, 5]]);
    expect(createEmbedding.mock.calls.map(([request]) => request.input.map((text: string) => text.length)))
      .toEqual([[100_000, 100_000], [150_000, 1], [OPENAI_EMBEDDING_REQUEST_TOKENS + 1]]);
  });

  it('indexes an under-cap document across requests in order, and a failed later request keeps the previous source', async () => {
    const storage = new MemoryStorageAdapter();
    const memory = new MemoryFn({ storage: { kind: 'memory' } }, storage, new OpenAIEmbedder({ apiKey: 'test-key' }));
    const scope = { tenantId: 'tenant-a', containerTags: ['docs'], sourceKey: 'big.md' };
    const first = await memory.upsertDocument({ ...scope, content: '# Seed\n\nSeed text.' });
    // 400 sections of about 1,000 bytes: about 400 KB, inside the 1 MiB body cap but over one request's budget.
    const content = Array.from({ length: 400 }, (_, index) => `# Section ${index}\n\n${'w'.repeat(1_000)}`).join('\n\n');
    createEmbedding.mockReset();
    createEmbedding.mockImplementationOnce(answer()).mockRejectedValueOnce(new ProviderError('provider down'));
    await expect(memory.upsertDocument({ ...scope, content })).rejects.toThrow('provider down');
    expect(await storage.getSourceState(scope)).toEqual({ contentHash: first.contentHash, chunkCount: 1 });
    createEmbedding.mockReset();
    createEmbedding.mockImplementation(answer());
    const result = await memory.upsertDocument({ ...scope, content });
    expect(result).toMatchObject({ unchanged: false, chunks: 400 });
    expect(createEmbedding.mock.calls.length).toBeGreaterThan(1);
    expect(createEmbedding.mock.calls.flatMap(([request]) => request.input)).toEqual(result.memories.map(chunk => chunk.content));
    // Each [1, n] is stored as embedded, so n is the ratio of its components.
    expect(result.memories.map(chunk => Math.round(chunk.embedding![1] / chunk.embedding![0]))).toEqual(Array.from({ length: 400 }, (_, index) => index + 1));
  });
});

describe('memoryfn OpenAI settings', () => {
  const scope = { tenantId: 'tenant-a', containerTags: ['docs'] };
  const embedding = { data: [{ index: 0, embedding: [0.6, 0.8] }] };

  function memoryWithOpenAI() {
    return memoryfn({
      storage: { kind: 'memory' },
      embedder: { provider: 'openai', apiKey: 'test-embedding-key', model: 'text-embedding-3-large', dims: 2 },
      llm: { provider: 'openai', apiKey: 'test-chat-key', model: 'gpt-4o', temperature: 0.25, maxTokens: 512 },
    });
  }

  beforeEach(() => {
    createEmbedding.mockReset().mockResolvedValue(embedding);
    createCompletion.mockReset();
  });

  it('sends the configured models, output options and environment to the original endpoints', async () => {
    for (const [name, value] of Object.entries(openAIEnv)) vi.stubEnv(name, value);
    const memory = memoryWithOpenAI();
    const fact = { content: 'A test fact.', type: 'conversational', confidence: 1, tags: [] };
    createCompletion.mockResolvedValue({ choices: [{ message: { content: JSON.stringify({ facts: [fact] }) } }] });

    expect(fetchProvider).not.toHaveBeenCalled();
    const result = await memory.add({ ...scope, content: 'Extract a fact.' });
    expect(result.memories).toMatchObject([{ content: fact.content, embedding: [0.6, 0.8] }]);
    expect(createCompletion).toHaveBeenCalledWith({
      model: 'gpt-4o',
      messages: [
        { role: 'system', content: 'You are a helpful assistant that outputs JSON.' },
        { role: 'user', content: expect.stringContaining('Extract a fact.') },
      ],
      temperature: 0.25,
      max_tokens: 512,
      response_format: { type: 'json_object' },
    });
    expect(createEmbedding).toHaveBeenCalledWith({ model: 'text-embedding-3-large', input: [fact.content], dimensions: 2 });
    expect(fetchProvider.mock.calls.map(([url, init]) => {
      const headers = new Headers(init?.headers);
      return [url, headers.get('openai-organization'), headers.get('openai-project'), headers.get('authorization')];
    })).toEqual([
      ['https://test-openai.example/v1/chat/completions', 'test-organization', 'test-project', 'Bearer test-chat-key'],
      ['https://test-openai.example/v1/embeddings', 'test-organization', 'test-project', 'Bearer test-embedding-key'],
    ]);
  });

  it.each([408, 409, 429, 500])('retries HTTP %i and uses the next successful response', async (status) => {
    createEmbedding.mockResolvedValueOnce(Response.json({}, { status }));
    vi.useFakeTimers();
    const result = memoryWithOpenAI().search({ ...scope, q: 'Find a fact.' });
    const check = expect(result).resolves.toBeDefined();
    await vi.waitFor(() => expect(createEmbedding).toHaveBeenCalledTimes(2));
    await check;
  });

  it.each([[500, 3], [400, 1]])('preserves HTTP %i after %i attempt(s)', async (status, attempts) => {
    createCompletion.mockImplementation(() => Response.json({}, { status }));
    vi.useFakeTimers();
    const result = memoryWithOpenAI().add({ ...scope, content: 'Extract a fact.' });
    const check = expect(result).rejects.toBeInstanceOf(ProviderError);
    const statusCheck = expect(result).rejects.toMatchObject({ status });
    await vi.waitFor(() => expect(createCompletion).toHaveBeenCalledTimes(attempts), { timeout: 3_000 });
    await Promise.all([check, statusCheck]);
    expect(createCompletion).toHaveBeenCalledTimes(attempts);
  });

  it('retries a connection failure and a ten-minute timeout', async () => {
    fetchProvider.mockRejectedValueOnce(new TypeError('fetch failed'));
    fetchProvider.mockImplementationOnce(async (_url, init) => new Promise((_, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
    }));
    vi.useFakeTimers();
    const result = memoryWithOpenAI().search({ ...scope, q: 'Find a fact.' });
    const check = expect(result).resolves.toBeDefined();
    await vi.waitFor(() => expect(fetchProvider).toHaveBeenCalledTimes(2));
    await vi.advanceTimersByTimeAsync(598_000);
    expect(fetchProvider).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(3_000);
    await check;
    expect(fetchProvider).toHaveBeenCalledTimes(3);
  });

  it('rejects both OpenAI providers at construction in a browser window', () => {
    vi.stubGlobal('window', { document: {} });
    vi.stubGlobal('navigator', {});

    expect(() => new OpenAIEmbedder({ apiKey: 'test-key' })).toThrow('cannot run in a browser');
    expect(() => new OpenAILLM({ apiKey: 'test-key' })).toThrow('cannot run in a browser');
    expect(fetchProvider).not.toHaveBeenCalled();
  });

  it.each([
    ['  https://test-openai.example/v1/  ', 'https://test-openai.example/v1/embeddings'],
    [' \t ', 'https://api.openai.com/v1/embeddings'],
  ])('normalizes OPENAI_BASE_URL %j', async (envValue, expectedUrl) => {
    vi.stubEnv('OPENAI_BASE_URL', envValue);
    await memoryWithOpenAI().search({ ...scope, q: 'Find a fact.' });
    expect(fetchProvider.mock.calls[0][0]).toBe(expectedUrl);
  });

  function disconnectedResponse(status: number) {
    const body = new ReadableStream({
      pull(controller) { controller.error(new TypeError('connection closed during body read')); },
    });
    return new Response(body, { status });
  }

  it.each([[503, 3], [400, 1]])('keeps HTTP %i when the body disconnects, with %i attempt(s)', async (status, attempts) => {
    createCompletion.mockImplementation(() => disconnectedResponse(status));
    vi.useFakeTimers();
    const result = memoryWithOpenAI().add({ ...scope, content: 'Extract a fact.' });
    const check = expect(result).rejects.toMatchObject({ name: 'ProviderError', status });
    await vi.waitFor(() => expect(fetchProvider).toHaveBeenCalledTimes(attempts));
    await check;
  });

  it('keeps a terminal HTTP status when reading its body times out', async () => {
    createCompletion.mockResolvedValue(new Response(new ReadableStream({}), { status: 400 }));
    vi.useFakeTimers();
    const result = memoryWithOpenAI().add({ ...scope, content: 'Extract a fact.' });
    const check = expect(result).rejects.toMatchObject({ name: 'ProviderError', status: 400 });
    await vi.waitFor(() => expect(fetchProvider).toHaveBeenCalledTimes(1));
    await vi.advanceTimersByTimeAsync(601_000);
    await check;
    expect(fetchProvider).toHaveBeenCalledTimes(1);
  });

  it('retries an interrupted successful response', async () => {
    createEmbedding.mockResolvedValueOnce(disconnectedResponse(200));
    vi.useFakeTimers();
    const result = memoryWithOpenAI().search({ ...scope, q: 'Find a fact.' });
    const check = expect(result).resolves.toBeDefined();
    await vi.waitFor(() => expect(fetchProvider).toHaveBeenCalledTimes(2));
    await check;
  });

  it('uses normal backoff for an excessive Retry-After', async () => {
    createEmbedding.mockResolvedValueOnce(Response.json({}, { status: 429, headers: { 'Retry-After': '3600' } }));
    vi.useFakeTimers();
    const result = memoryWithOpenAI().search({ ...scope, q: 'Find a fact.' });
    const check = expect(result).resolves.toBeDefined();
    await vi.waitFor(() => expect(fetchProvider).toHaveBeenCalledTimes(2));
    await check;
  });

  it.each([408, 409, 429, 500])('surfaces the first HTTP %i when OpenAI vetoes retries', async (status) => {
    const body = { error: { message: 'Do not retry this request' } };
    const answer = () => Response.json(body, { status, headers: { 'x-should-retry': 'false' } });
    createEmbedding.mockImplementation(answer);
    createCompletion.mockImplementation(answer);
    const memory = memoryWithOpenAI();
    const results = await Promise.allSettled([
      memory.search({ ...scope, q: 'Find a fact.' }),
      memory.add({ ...scope, content: 'Extract a fact.' }),
    ]);
    const rejected = { status: 'rejected', reason: { status, metadata: { body } } };
    expect(results).toMatchObject([rejected, rejected]);
    expect(createEmbedding).toHaveBeenCalledTimes(1);
    expect(createCompletion).toHaveBeenCalledTimes(1);
  });

  it.each([409, 503])('preserves the first HTTP %i as a LangFn error when both endpoints veto a retry', async (status) => {
    const answer = () => Response.json({}, { status, headers: { 'x-should-retry': 'false' } });
    createEmbedding.mockImplementation(answer);
    createCompletion.mockImplementation(answer);
    const memory = memoryWithOpenAI();

    const results = await Promise.allSettled([
      memory.search({ ...scope, q: 'Find a fact.' }),
      memory.add({ ...scope, content: 'Extract a fact.' }),
    ]);
    for (const result of results) {
      expect(result).toMatchObject({ status: 'rejected', reason: expect.any(LangFnError) });
      expect(result).toMatchObject({ reason: { status } });
    }
    expect(createEmbedding).toHaveBeenCalledTimes(1);
    expect(createCompletion).toHaveBeenCalledTimes(1);
  });

  it('surfaces a SyntaxError for malformed JSON from either successful endpoint', async () => {
    const answer = () => new Response('{', { status: 200, headers: { 'content-type': 'application/json' } });
    createEmbedding.mockImplementation(answer);
    createCompletion.mockImplementation(answer);
    const memory = memoryWithOpenAI();

    await Promise.all([
      expect(memory.search({ ...scope, q: 'Find a fact.' })).rejects.toBeInstanceOf(SyntaxError),
      expect(memory.add({ ...scope, content: 'Extract a fact.' })).rejects.toBeInstanceOf(SyntaxError),
    ]);
  });

  async function expectRetryAfter(delaySeconds: number) {
    vi.useFakeTimers();
    let retryAt = 0;
    createEmbedding.mockImplementationOnce(() => {
      retryAt = Date.now() + delaySeconds * 1_000;
      return Response.json({}, {
        status: 429,
        headers: { 'retry-after-ms': '0', 'Retry-After': String(delaySeconds) },
      });
    });

    const result = memoryWithOpenAI().search({ ...scope, q: 'Find a fact.' });
    const check = expect(result).resolves.toBeDefined();
    await vi.waitFor(() => expect(fetchProvider).toHaveBeenCalledTimes(1));
    await vi.advanceTimersByTimeAsync(retryAt - Date.now() - 1);
    expect(fetchProvider).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchProvider).toHaveBeenCalledTimes(2);
    await check;
  }

  it('uses Retry-After when retry-after-ms is zero', async () => {
    await expectRetryAfter(2);
  });

  it('honors a ten-second Retry-After when retry-after-ms is zero', async () => {
    await expectRetryAfter(10);
  });

  it.each([
    [503, 'seconds'],
    [503, 'HTTP date'],
    [429, 'milliseconds'],
  ])('retries HTTP %i from the headers using %s', async (status, format) => {
    vi.useFakeTimers();
    const cancel = vi.fn(() => new Promise<void>(() => {}));
    let retryAt = 0;
    createEmbedding.mockImplementationOnce(() => {
      const now = Date.now();
      retryAt = now + 2_000;
      const headers = new Headers({ 'Retry-After': '2' });
      if (format === 'HTTP date') {
        retryAt = Math.floor(retryAt / 1_000) * 1_000;
        headers.set('Retry-After', new Date(retryAt).toUTCString());
      } else if (format === 'milliseconds') {
        headers.set('Retry-After', '30');
        headers.set('retry-after-ms', '2000');
      }
      return new Response(new ReadableStream({ cancel }), { status, headers });
    });

    const result = memoryWithOpenAI().search({ ...scope, q: 'Find a fact.' });
    const check = expect(result).resolves.toBeDefined();
    await vi.waitFor(() => expect(cancel).toHaveBeenCalledTimes(1));
    await vi.advanceTimersByTimeAsync(retryAt - Date.now() - 100);
    expect(createEmbedding).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(200);
    await check;
    expect(createEmbedding).toHaveBeenCalledTimes(2);
  });
});
