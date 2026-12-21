import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import * as cloudflareQueues from '../src/queues/cloudflare.js';
import {
  createProcessingContainerDispatcher,
  DEFAULT_CONTAINER_BASE_URL,
  DEFAULT_DISPATCH_MAX_DIAGNOSTIC_STREAM_BYTES,
  DEFAULT_DISPATCH_RETRY_DELAY_SECONDS,
  MAX_DISPATCH_ATTEMPTS,
  MAX_DISPATCH_RETRY_DELAY_SECONDS,
  parseProcessingJobEnvelope,
  type ContainerFetchResponse,
  type ProcessingContainerBinding,
  type ProcessingContainerDispatcherOptions,
  type ProcessingJobAuthorizationContext,
  type ProcessingJobEnvelope,
} from '../src/queues/dispatch.js';

const TEST_TOKEN = 'test-container-token';
const packageDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');

interface CapturedRequest {
  url: string;
  method: string | undefined;
  headers: Record<string, string>;
  redirect: RequestRedirect | undefined;
  bodyText: string;
  bodyJson: unknown;
  signal: AbortSignal | null | undefined;
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...headers },
  });
}

function createFakeContainer(
  handler: (request: CapturedRequest) => Promise<ContainerFetchResponse> | ContainerFetchResponse,
) {
  const requests: CapturedRequest[] = [];
  const sentinel = { tag: 'bound-fetcher' };
  const binding = {
    sentinel,
    async fetch(this: unknown, input: string, init?: RequestInit): Promise<ContainerFetchResponse> {
      if ((this as { sentinel?: unknown })?.sentinel !== sentinel) {
        throw new TypeError('Illegal invocation: fetch detached from container binding');
      }
      const headerEntries = new Headers(init?.headers);
      const headers: Record<string, string> = {};
      headerEntries.forEach((value, key) => {
        headers[key.toLowerCase()] = value;
      });
      const bodyText = typeof init?.body === 'string' ? init.body : '';
      let bodyJson: unknown;
      try {
        bodyJson = JSON.parse(bodyText);
      } catch {
        bodyJson = undefined;
      }
      const captured: CapturedRequest = {
        url: input,
        method: init?.method,
        headers,
        redirect: init?.redirect,
        bodyText,
        bodyJson,
        signal: init?.signal,
      };
      requests.push(captured);
      return handler(captured);
    },
  };
  return { binding: binding as ProcessingContainerBinding, requests };
}

function makeEnvelope(overrides: Partial<ProcessingJobEnvelope> = {}): ProcessingJobEnvelope {
  return {
    fileId: 'file_1',
    versionId: 'ver_1',
    idempotencyKey: 'processing:file_1:ver_1:thumbnail',
    storageKey: 'tenants/tenant_a/files/file_1/ver_1/photo.png',
    mimeType: 'image/png',
    size: 4096,
    fileName: 'photo.png',
    tenantId: 'tenant_a',
    requestId: 'req_1',
    jobId: 'job_1',
    ...overrides,
  };
}

function createDispatcher(
  handler: (request: CapturedRequest) => Promise<ContainerFetchResponse> | ContainerFetchResponse,
  options: Partial<ProcessingContainerDispatcherOptions> = {},
) {
  const fake = createFakeContainer(handler);
  const authDefaults =
    options.authorizeJob === undefined && options.trustProducerEnvelopes === undefined
      ? { authorizeJob: () => ({ authorized: true as const }) }
      : {};
  const dispatcher = createProcessingContainerDispatcher({
    container: fake.binding,
    token: TEST_TOKEN,
    ...authDefaults,
    ...options,
  });
  return { dispatcher, ...fake };
}

describe('processing container dispatcher: success and identity preservation', () => {
  it('dispatches an authorized FILE-6/9 envelope preserving identity, attempt and headers', async () => {
    const authContexts: ProcessingJobAuthorizationContext[] = [];
    const authoritativeOwners = new Map([['file_1:ver_1', 'tenant_a']]);
    const { dispatcher, requests } = createDispatcher((req) => {
      expect(req.headers.authorization).toBe(`Bearer ${TEST_TOKEN}`);
      return jsonResponse({
        outcome: {
          status: 'completed',
          artifactsCreated: 2,
          skippedProcessors: [{ processor: 'thumbnail', instance: 1 }],
        },
      });
    }, {
      tenantId: 'tenant_a',
      authorizeJob: (ctx) => {
        authContexts.push(ctx);
        const owner = authoritativeOwners.get(`${ctx.fileId}:${ctx.versionId}`);
        return owner ? { authorized: true, tenantId: owner, allowForce: ctx.force } : { authorized: false };
      },
    });

    const envelope = makeEnvelope({ force: true });
    // Destructure dispatch to verify it does not rely on `this`.
    const { dispatch } = dispatcher;
    const result = await dispatch(envelope, { attempts: 3 });

    expect(dispatcher.endpoint).toBe(`${DEFAULT_CONTAINER_BASE_URL}/jobs`);
    expect(authContexts).toEqual([
      {
        fileId: 'file_1',
        versionId: 'ver_1',
        idempotencyKey: 'processing:file_1:ver_1:thumbnail',
        jobId: 'job_1',
        requestId: 'req_1',
        force: true,
        attempts: 3,
        expectedTenantId: 'tenant_a',
        envelopeTenantId: 'tenant_a',
      },
    ]);
    expect(requests).toHaveLength(1);
    expect(requests[0].url).toBe('http://container/jobs');
    expect(requests[0].method).toBe('POST');
    expect(requests[0].redirect).toBe('manual');
    expect(requests[0].headers['content-type']).toBe('application/json');
    expect(requests[0].headers.accept).toBe('application/json');
    // Advisory file details (storageKey, mimeType, size, fileName, tenantId) are omitted because the container reloads them from DB.
    expect(requests[0].bodyJson).toEqual({
      job: {
        fileId: 'file_1',
        versionId: 'ver_1',
        idempotencyKey: 'processing:file_1:ver_1:thumbnail',
        jobId: 'job_1',
        requestId: 'req_1',
        force: true,
      },
      attempts: 3,
    });

    expect(result).toEqual({
      status: 'success',
      httpStatus: 200,
      identity: {
        fileId: 'file_1',
        versionId: 'ver_1',
        idempotencyKey: 'processing:file_1:ver_1:thumbnail',
        jobId: 'job_1',
        requestId: 'req_1',
        tenantId: 'tenant_a',
        attempts: 3,
      },
      outcome: {
        status: 'completed',
        artifactsCreated: 2,
        skippedProcessors: [{ processor: 'thumbnail', instance: 1 }],
      },
    });
  });

  it('accepts producer-valid advisory metadata (1024-char MIME with TAB, TAB requestId) and omits invalid optional fields', async () => {
    const { dispatcher, requests } = createDispatcher(() =>
      jsonResponse({ outcome: { status: 'completed', artifactsCreated: 1, skippedProcessors: [] } }),
    );

    const longSvgMime = `image/svg+xml;\tcharset=utf-8; note=${'a'.repeat(900)}`;
    const producerEnvelope = {
      fileId: 'file_svg',
      versionId: 'ver_svg',
      idempotencyKey: 'key_svg',
      jobId: 'job_svg',
      requestId: 'req\twith-tab',
      mimeType: longSvgMime,
      storageKey: `tenants/t/files/${'k'.repeat(3000)}`,
      fileName: 'diagram\nwith-newline.svg',
      size: -5,
      tenantId: '   ',
      force: 'true',
    };

    const result = await dispatcher.dispatch(producerEnvelope, { attempts: 1 });
    expect(result).toEqual({
      status: 'success',
      httpStatus: 200,
      identity: {
        fileId: 'file_svg',
        versionId: 'ver_svg',
        idempotencyKey: 'key_svg',
        jobId: 'job_svg',
        requestId: 'req\twith-tab',
        attempts: 1,
      },
      outcome: { status: 'completed', artifactsCreated: 1, skippedProcessors: [] },
    });
    expect(requests[0].bodyJson).toEqual({
      job: {
        fileId: 'file_svg',
        versionId: 'ver_svg',
        idempotencyKey: 'key_svg',
        jobId: 'job_svg',
        requestId: 'req\twith-tab',
      },
      attempts: 1,
    });

    // Out-of-bounds optional container fields are omitted rather than turning the job terminal.
    const omittedOptional = parseProcessingJobEnvelope({
      fileId: 'file_2',
      versionId: 'ver_2',
      idempotencyKey: '',
      jobId: 42,
      requestId: 'r'.repeat(600),
      force: false,
    });
    expect(omittedOptional).toEqual({
      ok: true,
      job: { fileId: 'file_2', versionId: 'ver_2' },
    });
  });

  it('classifies a container duplicate outcome as success and defaults attempts to 1', async () => {
    const { dispatcher, requests } = createDispatcher(() => jsonResponse({ outcome: { status: 'duplicate' } }));

    const result = await dispatcher.dispatch({ fileId: 'file_min', versionId: 'ver_min' });

    expect(requests[0].bodyJson).toEqual({
      job: { fileId: 'file_min', versionId: 'ver_min' },
      attempts: 1,
    });
    expect(result).toEqual({
      status: 'success',
      httpStatus: 200,
      identity: { fileId: 'file_min', versionId: 'ver_min', attempts: 1 },
      outcome: { status: 'duplicate' },
    });
  });

  it('supports explicit unauthenticated bindings, trusted-producer opt-in, and custom baseUrl paths', async () => {
    const fake = createFakeContainer(() => jsonResponse({ outcome: { status: 'duplicate' } }));
    const dispatcher = createProcessingContainerDispatcher({
      container: fake.binding,
      baseUrl: 'https://processing.internal/region-eu///',
      allowUnauthenticated: true,
      trustProducerEnvelopes: true,
    });

    const result = await dispatcher.dispatch({ fileId: 'f1', versionId: 'v1' });

    expect(result.status).toBe('success');
    expect(dispatcher.endpoint).toBe('https://processing.internal/region-eu/jobs');
    expect(fake.requests[0].url).toBe('https://processing.internal/region-eu/jobs');
    expect(fake.requests[0].headers.authorization).toBeUndefined();
  });

  it('keeps concurrent dispatches and retried deliveries isolated with stable identity', async () => {
    const responses = [
      () => jsonResponse({ error: { code: 'FILEFN_CONTAINER_BUSY', message: 'busy' } }, 503, { 'retry-after': '12' }),
      () => jsonResponse({ outcome: { status: 'retry', errors: ['thumbnail: transient'] } }),
      () => jsonResponse({ outcome: { status: 'completed', artifactsCreated: 1, skippedProcessors: [] } }),
    ];
    let index = 0;
    const { dispatcher, requests } = createDispatcher(() => responses[index++]());

    const retryEnvelope = makeEnvelope({ fileId: 'file_retry', versionId: 'ver_retry', jobId: 'job_retry' });
    const attempt1 = await dispatcher.dispatch(retryEnvelope, { attempts: 1 });
    const attempt2 = await dispatcher.dispatch(retryEnvelope, { attempts: 2 });
    const attempt3 = await dispatcher.dispatch(retryEnvelope, { attempts: 3 });

    expect(attempt1).toMatchObject({ status: 'retryable', reason: 'container-busy', retryAfterSeconds: 12 });
    expect(attempt2).toMatchObject({ status: 'retryable', reason: 'container-retry' });
    expect(attempt3).toMatchObject({ status: 'success', outcome: { status: 'completed', artifactsCreated: 1 } });
    expect(requests.map((r) => (r.bodyJson as { attempts: number }).attempts)).toEqual([1, 2, 3]);
    expect(attempt1.identity).toMatchObject({ fileId: 'file_retry', versionId: 'ver_retry', jobId: 'job_retry', attempts: 1 });
    expect(attempt2.identity).toMatchObject({ fileId: 'file_retry', versionId: 'ver_retry', jobId: 'job_retry', attempts: 2 });
    expect(attempt3.identity).toMatchObject({ fileId: 'file_retry', versionId: 'ver_retry', jobId: 'job_retry', attempts: 3 });

    // Concurrent calls where the caller mutates its envelope object immediately after invoking dispatch.
    const concurrent = createDispatcher(async (req) => {
      const payload = req.bodyJson as { job: ProcessingJobEnvelope; attempts: number };
      await new Promise((r) => setTimeout(r, payload.attempts === 1 ? 20 : 5));
      return jsonResponse({ outcome: { status: 'completed', artifactsCreated: payload.attempts, skippedProcessors: [] } });
    });
    const mutableA = makeEnvelope({ fileId: 'file_a', versionId: 'ver_a', jobId: 'job_a' });
    const mutableB = makeEnvelope({ fileId: 'file_b', versionId: 'ver_b', jobId: 'job_b' });
    const promiseA = concurrent.dispatcher.dispatch(mutableA, { attempts: 1 });
    mutableA.fileId = 'mutated_after_call';
    const promiseB = concurrent.dispatcher.dispatch(mutableB, { attempts: 2 });
    mutableB.versionId = 'mutated_after_call';

    const [resA, resB] = await Promise.all([promiseA, promiseB]);
    expect(resA).toMatchObject({ status: 'success', identity: { fileId: 'file_a', versionId: 'ver_a', jobId: 'job_a', attempts: 1 } });
    expect(resB).toMatchObject({ status: 'success', identity: { fileId: 'file_b', versionId: 'ver_b', jobId: 'job_b', attempts: 2 } });
  });
});

describe('processing container dispatcher: transient and retryable errors', () => {
  it.each([
    [
      '200 retry outcome',
      () => jsonResponse({ outcome: { status: 'retry', errors: ['ocr: transient failure'] } }),
      { status: 'retryable', reason: 'container-retry', httpStatus: 200, retryAfterSeconds: 30, errors: ['ocr: transient failure'] },
    ],
    [
      '503 container busy with Retry-After seconds',
      () => jsonResponse({ error: { code: 'FILEFN_CONTAINER_BUSY', message: 'no job slot freed up in time' } }, 503, { 'retry-after': '45' }),
      { status: 'retryable', reason: 'container-busy', httpStatus: 503, retryAfterSeconds: 45, errorCode: 'FILEFN_CONTAINER_BUSY' },
    ],
    [
      '429 rate limited with Retry-After',
      () => jsonResponse({ error: { code: 'RATE_LIMITED', message: 'slow down' } }, 429, { 'retry-after': '15' }),
      { status: 'retryable', reason: 'rate-limited', httpStatus: 429, retryAfterSeconds: 15, errorCode: 'RATE_LIMITED' },
    ],
    [
      '500 internal container error',
      () => jsonResponse({ error: { code: 'FILEFN_CONTAINER_JOB_ERROR', message: 'the job could not be run' } }, 500),
      { status: 'retryable', reason: 'container-error', httpStatus: 500, retryAfterSeconds: 30, errorCode: 'FILEFN_CONTAINER_JOB_ERROR' },
    ],
    [
      '502 bad gateway HTML body does not leak raw HTML',
      () => new Response('<html><body>502 Bad Gateway</body></html>', { status: 502, headers: { 'content-type': 'text/html' } }),
      { status: 'retryable', reason: 'container-error', httpStatus: 502, retryAfterSeconds: 30, message: 'container returned HTTP 502' },
    ],
    [
      '401 unauthorized (misconfiguration should retry, not drop)',
      () => jsonResponse({ error: { code: 'FILEFN_CONTAINER_UNAUTHORIZED', message: 'a valid bearer token is required' } }, 401),
      { status: 'retryable', reason: 'unauthorized', httpStatus: 401, retryAfterSeconds: 30, errorCode: 'FILEFN_CONTAINER_UNAUTHORIZED' },
    ],
    [
      '403 forbidden',
      () => new Response('', { status: 403 }),
      { status: 'retryable', reason: 'unauthorized', httpStatus: 403, retryAfterSeconds: 30 },
    ],
    [
      '408 request timeout',
      () => new Response('', { status: 408 }),
      { status: 'retryable', reason: 'timeout', httpStatus: 408, retryAfterSeconds: 30 },
    ],
    [
      '404/405/415 container route mismatch',
      () => jsonResponse({ error: { code: 'FILEFN_CONTAINER_UNSUPPORTED_MEDIA_TYPE', message: 'wrong content-type' } }, 415),
      { status: 'retryable', reason: 'http-error', httpStatus: 415, retryAfterSeconds: 30, errorCode: 'FILEFN_CONTAINER_UNSUPPORTED_MEDIA_TYPE' },
    ],
    [
      '302 redirect is never followed or treated as success',
      () => new Response('redirecting', { status: 302, headers: { location: 'https://evil.example/steal' } }),
      { status: 'retryable', reason: 'unexpected-redirect', httpStatus: 302, retryAfterSeconds: 30 },
    ],
    [
      '204 no content is never treated as success',
      () => new Response(null, { status: 204 }),
      { status: 'retryable', reason: 'invalid-response', httpStatus: 204, retryAfterSeconds: 30 },
    ],
  ])('classifies %s as retryable and preserves job identity', async (_label, makeResponse, expected) => {
    const { dispatcher } = createDispatcher(makeResponse);
    const result = await dispatcher.dispatch(makeEnvelope(), { attempts: 2 });

    expect(result).toMatchObject({
      ...expected,
      identity: { fileId: 'file_1', versionId: 'ver_1', jobId: 'job_1', attempts: 2 },
    });
    expect(result.identity?.tenantId).toBeUndefined();
    expect(result.status).not.toBe('success');
  });

  it.each([
    ['non-JSON 200 body', () => new Response('ok', { status: 200 })],
    ['200 missing outcome', () => jsonResponse({ status: 'ok' })],
    ['200 unknown outcome status', () => jsonResponse({ outcome: { status: 'accepted' } })],
    ['200 completed missing artifactsCreated', () => jsonResponse({ outcome: { status: 'completed', skippedProcessors: [] } })],
    ['200 completed invalid skippedProcessors', () => jsonResponse({ outcome: { status: 'completed', artifactsCreated: 1, skippedProcessors: [{ processor: 'thumb', instance: 0 }] } })],
    ['200 dropped invalid reason', () => jsonResponse({ outcome: { status: 'dropped', reason: 'unknown' } })],
    ['200 retry non-string errors', () => jsonResponse({ outcome: { status: 'retry', errors: [123] } })],
    [
      '200 oversized non-diagnostic response body',
      () =>
        jsonResponse({
          outcome: {
            status: 'completed',
            artifactsCreated: 1,
            skippedProcessors: Array.from({ length: 40 }, (_, i) => ({ processor: 'thumbnail', instance: i + 1 })),
          },
        }),
    ],
  ])('treats malformed %s as retryable invalid-response, never success', async (_label, makeResponse) => {
    const { dispatcher } = createDispatcher(makeResponse, { maxResponseBytes: 1_024 });
    const result = await dispatcher.dispatch(makeEnvelope());

    expect(result).toMatchObject({
      status: 'retryable',
      reason: 'invalid-response',
      httpStatus: 200,
      retryAfterSeconds: DEFAULT_DISPATCH_RETRY_DELAY_SECONDS,
    });
  });

  it('preserves terminal failed and retry outcomes when container error diagnostics exceed maxResponseBytes', async () => {
    const ocrStderr = `ocr: tesseract failed: "quoted"\nline2 😀 ${'e'.repeat(1_200_000)}`;
    const largeFailedBody = JSON.stringify({ outcome: { status: 'failed', errors: [ocrStderr] } });
    const { dispatcher: defaultCap } = createDispatcher(
      () =>
        new Response(largeFailedBody, {
          status: 200,
          headers: {
            'content-type': 'application/json; charset=utf-8',
            'content-length': String(Buffer.byteLength(largeFailedBody)),
          },
        }),
    );
    const failedResult = await defaultCap.dispatch(makeEnvelope());
    expect(failedResult).toMatchObject({
      status: 'terminal',
      reason: 'job-failed',
      httpStatus: 200,
      outcome: { status: 'failed' },
    });
    expect(failedResult.status === 'terminal' ? failedResult.errors?.[0] : '').toMatch(/^ocr: tesseract failed: "quoted"\nline2 😀 e+$/);
    expect(failedResult.status === 'terminal' ? failedResult.message : '').toContain('ocr: tesseract failed:');

    // Works with small maxResponseBytes, reverse key order, chunked streams, escaped surrogates, and > 32 errors.
    const emojiPayload = JSON.stringify({
      outcome: {
        errors: [
          `${'a'.repeat(250)}😀\\uD83D\\uDE00${'b'.repeat(2_000)}`,
          ...Array.from({ length: 40 }, (_, idx) => `err-${idx}-${'z'.repeat(200)}`),
        ],
        status: 'failed',
      },
    });
    const encoded = new TextEncoder().encode(emojiPayload);
    const chunkedEmoji = createDispatcher(
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              for (let offset = 0; offset < encoded.byteLength; offset += 17) {
                controller.enqueue(encoded.subarray(offset, offset + 17));
              }
              controller.close();
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      { maxResponseBytes: 1_024 },
    );
    const chunkedRes = await chunkedEmoji.dispatcher.dispatch(makeEnvelope());
    expect(chunkedRes).toMatchObject({ status: 'terminal', reason: 'job-failed', httpStatus: 200 });

    // Large retry diagnostics remain retryable container-retry (not invalid-response).
    const largeRetry = createDispatcher(
      () => jsonResponse({ outcome: { status: 'retry', errors: [`ocr: transient ${'r'.repeat(100_000)}`] } }),
      { maxResponseBytes: 1_024 },
    );
    expect(await largeRetry.dispatcher.dispatch(makeEnvelope())).toMatchObject({
      status: 'retryable',
      reason: 'container-retry',
      httpStatus: 200,
    });

    // Truncated, syntactically invalid, non-diagnostic-smuggled, or over-wire-cap 200 streams still fail as invalid-response.
    const truncated = createDispatcher(
      () => new Response(`{"outcome":{"status":"failed","errors":["${'x'.repeat(3_000)}`, { status: 200 }),
      { maxResponseBytes: 1_024 },
    );
    expect(await truncated.dispatcher.dispatch(makeEnvelope())).toMatchObject({
      status: 'retryable',
      reason: 'invalid-response',
      httpStatus: 200,
    });

    const badEscapeAfterCap = createDispatcher(
      () => new Response(`{"outcome":{"status":"failed","errors":["${'x'.repeat(3_000)}\\q"]}}`, { status: 200 }),
      { maxResponseBytes: 1_024 },
    );
    expect(await badEscapeAfterCap.dispatcher.dispatch(makeEnvelope())).toMatchObject({
      status: 'retryable',
      reason: 'invalid-response',
      httpStatus: 200,
    });

    const nonStringAfterCap = createDispatcher(
      () => new Response(`{"outcome":{"status":"failed","errors":["${'x'.repeat(3_000)}",123]}}`, { status: 200 }),
      { maxResponseBytes: 1_024 },
    );
    expect(await nonStringAfterCap.dispatcher.dispatch(makeEnvelope())).toMatchObject({
      status: 'retryable',
      reason: 'invalid-response',
      httpStatus: 200,
    });

    const smuggledCompleted = createDispatcher(
      () =>
        jsonResponse({
          outcome: { status: 'completed', artifactsCreated: 1, skippedProcessors: [], errors: ['x'.repeat(3_000)] },
        }),
      { maxResponseBytes: 1_024 },
    );
    expect(await smuggledCompleted.dispatcher.dispatch(makeEnvelope())).toMatchObject({
      status: 'retryable',
      reason: 'invalid-response',
      httpStatus: 200,
    });

    let streamCapCancelled = false;
    const overWireCap = createDispatcher(
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              controller.enqueue(new TextEncoder().encode('{"outcome":{"status":"failed","errors":["' + 'x'.repeat(2_000)));
            },
            cancel() {
              streamCapCancelled = true;
            },
          }),
          { status: 200 },
        ),
      { maxResponseBytes: 1_024, maxDiagnosticStreamBytes: 2_048 },
    );
    expect(await overWireCap.dispatcher.dispatch(makeEnvelope())).toMatchObject({
      status: 'retryable',
      reason: 'invalid-response',
      httpStatus: 200,
    });
    expect(streamCapCancelled).toBe(true);
  });

  it('parses Retry-After HTTP-date headers, clamps large delays, and falls back on invalid headers', async () => {
    const fixedNow = Date.UTC(2026, 11, 21, 10, 0, 0);
    const futureDate = new Date(fixedNow + 75_000).toUTCString();
    const pastDate = new Date(fixedNow - 10_000).toUTCString();

    const cases: Array<[string, number]> = [
      [futureDate, 75],
      [pastDate, 0],
      ['0', 0],
      ['999999', 600],
      ['not-a-date', 20],
      ['-5', 20],
      ['1.5', 20],
    ];

    for (const [header, expectedDelay] of cases) {
      const { dispatcher } = createDispatcher(
        () => new Response('', { status: 503, headers: { 'retry-after': header } }),
        { defaultRetryDelaySeconds: 20, maxRetryDelaySeconds: 600, now: () => fixedNow },
      );
      const result = await dispatcher.dispatch(makeEnvelope());
      expect(result).toMatchObject({ status: 'retryable', retryAfterSeconds: expectedDelay });
    }
    // Clamps implicit defaultRetryDelaySeconds when maxRetryDelaySeconds is configured below 30.
    const lowCap = createDispatcher(() => new Response('', { status: 503 }), { maxRetryDelaySeconds: 10 });
    expect(await lowCap.dispatcher.dispatch(makeEnvelope())).toMatchObject({
      status: 'retryable',
      reason: 'container-busy',
      retryAfterSeconds: 10,
    });
    const zeroCap = createDispatcher(() => new Response('', { status: 503 }), { maxRetryDelaySeconds: 0 });
    expect(await zeroCap.dispatcher.dispatch(makeEnvelope())).toMatchObject({
      status: 'retryable',
      reason: 'container-busy',
      retryAfterSeconds: 0,
    });
  });

  it('classifies network errors, timeouts, and aborts as retryable without leaking bearer tokens', async () => {
    const net = createDispatcher(async () => {
      throw new Error(`socket failed with Bearer ${TEST_TOKEN}`);
    });
    const netResult = await net.dispatcher.dispatch(makeEnvelope());
    expect(netResult).toMatchObject({ status: 'retryable', reason: 'network-error' });
    expect(netResult.status === 'retryable' ? netResult.message : '').not.toContain(TEST_TOKEN);

    const slow = createDispatcher(
      async (req) =>
        new Promise((_resolve, reject) => {
          req.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        }),
      { timeoutMs: 20 },
    );
    const timeoutResult = await slow.dispatcher.dispatch(makeEnvelope());
    expect(timeoutResult).toMatchObject({ status: 'retryable', reason: 'timeout' });

    const preAborted = new AbortController();
    preAborted.abort();
    const { dispatcher: abortedDisp, requests: abortedReqs } = createDispatcher(() =>
      jsonResponse({ outcome: { status: 'duplicate' } }),
    );
    const preAbortedResult = await abortedDisp.dispatch(makeEnvelope(), { signal: preAborted.signal });
    expect(preAbortedResult).toMatchObject({ status: 'retryable', reason: 'aborted' });
    expect(abortedReqs).toHaveLength(0);

    // In-flight caller abort combined with timeoutMs must report aborted, not timeout.
    const inFlightAbort = new AbortController();
    const inFlight = createDispatcher(
      async (req) =>
        new Promise((_resolve, reject) => {
          req.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        }),
      { timeoutMs: 5_000 },
    );
    const pending = inFlight.dispatcher.dispatch(makeEnvelope(), { signal: inFlightAbort.signal });
    inFlightAbort.abort();
    expect(await pending).toMatchObject({ status: 'retryable', reason: 'aborted' });

    // Non-cooperative binding whose fetch ignores signal and never settles still times out.
    const hungFetch = createDispatcher(() => new Promise<ContainerFetchResponse>(() => {}), { timeoutMs: 20 });
    expect(await hungFetch.dispatcher.dispatch(makeEnvelope())).toMatchObject({
      status: 'retryable',
      reason: 'timeout',
    });

    // Caller abort right after dispatch() returns (before queued microtask runs) must never invoke authorizeJob or fetch.
    const preMicrotaskAbort = new AbortController();
    let preMicrotaskAuthCalls = 0;
    const preMicrotask = createDispatcher(() => jsonResponse({ outcome: { status: 'duplicate' } }), {
      authorizeJob: () => {
        preMicrotaskAuthCalls += 1;
        return { authorized: true };
      },
    });
    const preMicrotaskPending = preMicrotask.dispatcher.dispatch(makeEnvelope(), { signal: preMicrotaskAbort.signal });
    preMicrotaskAbort.abort();
    expect(await preMicrotaskPending).toMatchObject({ status: 'retryable', reason: 'aborted' });
    expect(preMicrotaskAuthCalls).toBe(0);
    expect(preMicrotask.requests).toHaveLength(0);

    // Same without authorizeJob (explicit trusted-producer opt-in): caller abort before queued container.fetch runs must not POST.
    const preFetchAbort = new AbortController();
    const preFetch = createDispatcher(() => jsonResponse({ outcome: { status: 'duplicate' } }), {
      trustProducerEnvelopes: true,
    });
    const preFetchPending = preFetch.dispatcher.dispatch(makeEnvelope(), { signal: preFetchAbort.signal });
    preFetchAbort.abort();
    expect(await preFetchPending).toMatchObject({ status: 'retryable', reason: 'aborted' });
    expect(preFetch.requests).toHaveLength(0);

    // Non-cooperative binding that resolves 200 AFTER caller cancellation (late, or same-turn in either order)
    // must return aborted and release the abandoned response body exactly once.
    for (const mode of ['late', 'abort-then-resolve', 'resolve-then-abort'] as const) {
      let resolvePending!: (res: ContainerFetchResponse) => void;
      let markStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        markStarted = resolve;
      });
      let cancelCount = 0;
      const abortCtrl = new AbortController();
      const nonCoop = createDispatcher(() => {
        markStarted();
        return new Promise<ContainerFetchResponse>((resolve) => {
          resolvePending = resolve;
        });
      });
      const pendingCall = nonCoop.dispatcher.dispatch(makeEnvelope(), { signal: abortCtrl.signal });
      await started;
      const makeCancelTrackedResponse = () =>
        new Response(
          new ReadableStream<Uint8Array>({
            cancel() {
              cancelCount += 1;
            },
          }),
          { status: 200 },
        );

      if (mode === 'late') {
        abortCtrl.abort();
        expect(await pendingCall).toMatchObject({ status: 'retryable', reason: 'aborted' });
        resolvePending(makeCancelTrackedResponse());
      } else if (mode === 'abort-then-resolve') {
        abortCtrl.abort();
        resolvePending(makeCancelTrackedResponse());
        expect(await pendingCall).toMatchObject({ status: 'retryable', reason: 'aborted' });
      } else {
        resolvePending(makeCancelTrackedResponse());
        abortCtrl.abort();
        expect(await pendingCall).toMatchObject({ status: 'retryable', reason: 'aborted' });
      }
      await new Promise((r) => setTimeout(r, 10));
      expect(cancelCount).toBe(1);
    }

    // Non-cooperative stream whose read() and cancel() both hang still settles on timeoutMs.
    const stalledStream = new ReadableStream<Uint8Array>({
      pull() {
        return new Promise(() => {});
      },
      cancel() {
        return new Promise(() => {});
      },
    });
    const stalledBody = createDispatcher(
      () => new Response(stalledStream, { status: 200, headers: { 'content-type': 'application/json' } }),
      { timeoutMs: 20 },
    );
    expect(await stalledBody.dispatcher.dispatch(makeEnvelope())).toMatchObject({
      status: 'retryable',
      reason: 'timeout',
    });

    // Known outcomes (redirect, declared oversized, streamed oversized) return immediately without awaiting hung or rejecting cancel(), even with no timeoutMs.
    const cleanupCases: Array<{
      label: string;
      makeResponse: (onCancel: () => Promise<void>) => Response;
      expectedReason: 'unexpected-redirect' | 'invalid-response';
      expectedStatus: number;
    }> = [
      {
        label: 'redirect with hung cancel',
        makeResponse: (onCancel) =>
          new Response(new ReadableStream<Uint8Array>({ cancel: onCancel }), {
            status: 302,
            headers: { location: 'https://evil.example' },
          }),
        expectedReason: 'unexpected-redirect',
        expectedStatus: 302,
      },
      {
        label: 'declared oversized with rejecting cancel',
        makeResponse: (onCancel) =>
          new Response(
            new ReadableStream<Uint8Array>({
              cancel: () => onCancel().then(() => Promise.reject(new Error('cancel failed'))),
            }),
            { status: 200, headers: { 'content-length': String(DEFAULT_DISPATCH_MAX_DIAGNOSTIC_STREAM_BYTES + 1) } },
          ),
        expectedReason: 'invalid-response',
        expectedStatus: 200,
      },
      {
        label: 'streamed oversized with hung cancel',
        makeResponse: (onCancel) =>
          new Response(
            new ReadableStream<Uint8Array>({
              pull(controller) {
                controller.enqueue(new Uint8Array(600).fill(65));
              },
              cancel: onCancel,
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
        expectedReason: 'invalid-response',
        expectedStatus: 200,
      },
    ];

    for (const testCase of cleanupCases) {
      let cancelStarted = false;
      const onCancel = () => {
        cancelStarted = true;
        return testCase.label.includes('rejecting') ? Promise.resolve() : new Promise<void>(() => {});
      };
      const disp = createDispatcher(() => testCase.makeResponse(onCancel), { maxResponseBytes: 1_024 });
      const res = await disp.dispatcher.dispatch(makeEnvelope());
      expect(res).toMatchObject({
        status: 'retryable',
        reason: testCase.expectedReason,
        httpStatus: testCase.expectedStatus,
      });
      expect(cancelStarted).toBe(true);
    }

    // Stream continuously returning empty Uint8Array chunks must yield to timeoutMs and bound no-progress reads.
    let emptyTimeoutCancelled = false;
    const emptyTimeoutStream = createDispatcher(
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              controller.enqueue(new Uint8Array(0));
            },
            cancel() {
              emptyTimeoutCancelled = true;
            },
          }),
          { status: 200 },
        ),
      { timeoutMs: 25 },
    );
    expect(await emptyTimeoutStream.dispatcher.dispatch(makeEnvelope())).toMatchObject({
      status: 'retryable',
      reason: 'timeout',
    });
    expect(emptyTimeoutCancelled).toBe(true);

    let emptyNoTimeoutCancelled = false;
    const emptyNoTimeoutStream = createDispatcher(
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              controller.enqueue(new Uint8Array(0));
            },
            cancel() {
              emptyNoTimeoutCancelled = true;
            },
          }),
          { status: 200 },
        ),
    );
    expect(await emptyNoTimeoutStream.dispatcher.dispatch(makeEnvelope())).toMatchObject({
      status: 'retryable',
      reason: 'invalid-response',
      httpStatus: 200,
    });
    expect(emptyNoTimeoutCancelled).toBe(true);
  });

  it('enforces maxResponseBytes incrementally on streams and bounded readers without calling unbounded text()', async () => {
    let cancelled = false;
    const oversizedStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(600).fill(65));
      },
      cancel() {
        cancelled = true;
      },
    });
    const streamed = createDispatcher(
      () => new Response(oversizedStream, { status: 200, headers: { 'content-type': 'application/json' } }),
      { maxResponseBytes: 1_024 },
    );
    expect(await streamed.dispatcher.dispatch(makeEnvelope())).toMatchObject({
      status: 'retryable',
      reason: 'invalid-response',
      httpStatus: 200,
    });
    expect(cancelled).toBe(true);

    // Non-stream binding using readBoundedText(maxBytes) succeeds within bound and rejects when exceeded.
    const seenLimits: number[] = [];
    const bounded = createDispatcher(
      () => ({
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        body: null,
        readBoundedText: async (maxBytes) => {
          seenLimits.push(maxBytes);
          return JSON.stringify({ outcome: { status: 'duplicate' } });
        },
      }),
      { maxResponseBytes: 2_048 },
    );
    expect(await bounded.dispatcher.dispatch(makeEnvelope())).toMatchObject({
      status: 'success',
      httpStatus: 200,
      outcome: { status: 'duplicate' },
    });
    expect(seenLimits).toEqual([2_048]);

    const boundedOversized = createDispatcher(
      () => ({
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        readBoundedText: async () => null,
      }),
      { maxResponseBytes: 1_024 },
    );
    expect(await boundedOversized.dispatcher.dispatch(makeEnvelope())).toMatchObject({
      status: 'retryable',
      reason: 'invalid-response',
      httpStatus: 200,
    });

    // Text-only binding without a stream or readBoundedText never invokes unbounded text().
    let textCalled = false;
    const textOnly = createDispatcher(
      () =>
        ({
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          body: null,
          text: async () => {
            textCalled = true;
            return JSON.stringify({ outcome: { status: 'duplicate' } });
          },
        }) as unknown as ContainerFetchResponse,
      { maxResponseBytes: 1_024 },
    );
    expect(await textOnly.dispatcher.dispatch(makeEnvelope())).toMatchObject({
      status: 'retryable',
      reason: 'invalid-response',
      httpStatus: 200,
    });
    expect(textCalled).toBe(false);

    // Missing body property (undefined) without readBoundedText fails closed even on non-200.
    const missingBody = createDispatcher(() => ({ status: 400, headers: new Headers() }));
    expect(await missingBody.dispatcher.dispatch(makeEnvelope())).toMatchObject({
      status: 'retryable',
      reason: 'invalid-response',
      httpStatus: 400,
    });

    // Broken container binding returning null instead of a Response object.
    const broken = createDispatcher(() => null as unknown as ContainerFetchResponse);
    expect(await broken.dispatcher.dispatch(makeEnvelope())).toMatchObject({
      status: 'retryable',
      reason: 'invalid-response',
    });
  });
});

describe('processing container dispatcher: terminal errors and invalid envelopes', () => {
  it.each([
    [
      '200 failed outcome (never appears successful)',
      () => jsonResponse({ outcome: { status: 'failed', errors: ['thumbnail: corrupt image'] } }),
      { status: 'terminal', reason: 'job-failed', httpStatus: 200, errors: ['thumbnail: corrupt image'] },
    ],
    [
      '200 dropped version-deleted outcome (never appears successful)',
      () => jsonResponse({ outcome: { status: 'dropped', reason: 'version-deleted' } }),
      { status: 'terminal', reason: 'job-dropped', httpStatus: 200, outcome: { status: 'dropped', reason: 'version-deleted' } },
    ],
    [
      '200 dropped invalid-job outcome',
      () => jsonResponse({ outcome: { status: 'dropped', reason: 'invalid-job' } }),
      { status: 'terminal', reason: 'job-dropped', httpStatus: 200, outcome: { status: 'dropped', reason: 'invalid-job' } },
    ],
    [
      '400 invalid request',
      () => jsonResponse({ error: { code: 'FILEFN_CONTAINER_REQUEST_INVALID', message: 'bad body' } }, 400),
      { status: 'terminal', reason: 'invalid-request', httpStatus: 400, errorCode: 'FILEFN_CONTAINER_REQUEST_INVALID' },
    ],
    [
      '413 body too large',
      () => jsonResponse({ error: { code: 'FILEFN_CONTAINER_BODY_TOO_LARGE', message: 'too large' } }, 413),
      { status: 'terminal', reason: 'payload-too-large', httpStatus: 413, errorCode: 'FILEFN_CONTAINER_BODY_TOO_LARGE' },
    ],
  ])('classifies %s as terminal and preserves identity', async (_label, makeResponse, expected) => {
    const { dispatcher } = createDispatcher(makeResponse);
    const result = await dispatcher.dispatch(makeEnvelope(), { attempts: 4 });

    expect(result).toMatchObject({
      ...expected,
      identity: { fileId: 'file_1', versionId: 'ver_1', jobId: 'job_1', attempts: 4 },
    });
    expect(result.status).toBe('terminal');
  });

  it('rejects oversized serialized payloads before calling the container', async () => {
    const { dispatcher, requests } = createDispatcher(() => jsonResponse({ outcome: { status: 'duplicate' } }), {
      maxBodyBytes: 1_024,
    });
    const largeEnvelope = makeEnvelope({
      fileId: 'f'.repeat(400),
      versionId: 'v'.repeat(400),
      idempotencyKey: 'k'.repeat(400),
    });

    const result = await dispatcher.dispatch(largeEnvelope);

    expect(result).toMatchObject({
      status: 'terminal',
      reason: 'payload-too-large',
      identity: { fileId: 'f'.repeat(400), versionId: 'v'.repeat(400), attempts: 1 },
    });
    expect(requests).toHaveLength(0);
  });

  it.each([
    ['null envelope', null, undefined],
    ['string envelope', 'file_1', undefined],
    ['array envelope', [makeEnvelope()], undefined],
    ['Date envelope', new Date(), undefined],
    ['missing fileId', { versionId: 'ver_1' }, undefined],
    ['blank fileId', { fileId: '   ', versionId: 'ver_1' }, undefined],
    ['control char in fileId', { fileId: 'file\n1', versionId: 'ver_1' }, undefined],
    ['too-long fileId', { fileId: 'f'.repeat(513), versionId: 'ver_1' }, undefined],
    ['missing versionId', { fileId: 'file_1' }, undefined],
    ['attempts zero', makeEnvelope(), { attempts: 0 }],
    ['attempts negative', makeEnvelope(), { attempts: -2 }],
    ['attempts fractional', makeEnvelope(), { attempts: 1.5 }],
    ['attempts string', makeEnvelope(), { attempts: '2' as unknown as number }],
    ['attempts above max', makeEnvelope(), { attempts: MAX_DISPATCH_ATTEMPTS + 1 }],
    ['invalid signal', makeEnvelope(), { signal: 'not-a-signal' as unknown as AbortSignal }],
  ])('rejects invalid input (%s) as terminal without calling the container', async (_label, envelope, opts) => {
    const { dispatcher, requests } = createDispatcher(() => jsonResponse({ outcome: { status: 'duplicate' } }));

    const result = await dispatcher.dispatch(envelope, opts);

    expect(result).toMatchObject({ status: 'terminal', reason: 'invalid-envelope' });
    expect(requests).toHaveLength(0);
  });
});

describe('processing container dispatcher: trust boundary and configuration', () => {
  it('strips untrusted extra properties and ignores prototype properties on envelopes', async () => {
    const { dispatcher, requests } = createDispatcher(() => jsonResponse({ outcome: { status: 'duplicate' } }));
    const inherited = Object.create({ fileId: 'inherited_file', versionId: 'inherited_ver', tenantId: 'inherited_tenant' });
    expect(parseProcessingJobEnvelope(inherited)).toEqual({
      ok: false,
      message: 'job envelope must be a plain object',
    });

    const untrusted = {
      fileId: 'file_1',
      versionId: 'ver_1',
      idempotencyKey: 'key_1',
      containerUrl: 'https://attacker.example/jobs',
      baseUrl: 'https://attacker.example',
      token: 'attacker-token',
      authorization: 'Bearer attacker-token',
      extra: { nested: true },
    };

    const result = await dispatcher.dispatch(untrusted);

    expect(result.status).toBe('success');
    expect(requests[0].url).toBe('http://container/jobs');
    expect(requests[0].headers.authorization).toBe(`Bearer ${TEST_TOKEN}`);
    expect(requests[0].bodyJson).toEqual({
      job: { fileId: 'file_1', versionId: 'ver_1', idempotencyKey: 'key_1' },
      attempts: 1,
    });
  });

  it('enforces authoritative tenant ownership via authorizeJob fail-closed without calling the container', async () => {
    const fileOwners = new Map<string, string>([
      ['file_a:ver_a', 'tenant_a'],
      ['file_b:ver_b', 'tenant_b'],
    ]);
    const authorizeFromDb = (ctx: ProcessingJobAuthorizationContext) => {
      const owner = fileOwners.get(`${ctx.fileId}:${ctx.versionId}`);
      if (!owner) return { authorized: false as const, reason: 'scope-mismatch' as const };
      return { authorized: true as const, tenantId: owner };
    };

    const { dispatcher, requests } = createDispatcher(() => jsonResponse({ outcome: { status: 'duplicate' } }), {
      tenantId: 'tenant_a',
      authorizeJob: authorizeFromDb,
    });

    // Cross-tenant attack: forged envelope claims tenant_a while pointing to tenant_b's file.
    const forgedLabel = await dispatcher.dispatch(
      makeEnvelope({ fileId: 'file_b', versionId: 'ver_b', tenantId: 'tenant_a' }),
    );
    const conflictingCallScope = await dispatcher.dispatch(
      makeEnvelope({ fileId: 'file_a', versionId: 'ver_a', tenantId: 'tenant_a' }),
      { tenantId: 'tenant_b' },
    );

    expect(forgedLabel).toMatchObject({ status: 'terminal', reason: 'scope-mismatch', identity: { fileId: 'file_b' } });
    expect(forgedLabel.identity?.tenantId).toBeUndefined();
    expect(conflictingCallScope).toMatchObject({ status: 'terminal', reason: 'scope-mismatch' });
    expect(requests).toHaveLength(0);

    // Authorized cross-tenant replacement: writer in tenant_b replaces tenant_a's file, so producer emits
    // advisory tenantId 'tenant_b' while authoritative DB ownership is still 'tenant_a'.
    const seenAdvisoryContexts: ProcessingJobAuthorizationContext[] = [];
    const scopedReplacement = createDispatcher(() => jsonResponse({ outcome: { status: 'duplicate' } }), {
      tenantId: 'tenant_a',
      authorizeJob: (ctx) => {
        seenAdvisoryContexts.push(ctx);
        return authorizeFromDb(ctx);
      },
    });
    const crossTenantReplacement = await scopedReplacement.dispatcher.dispatch(
      makeEnvelope({ fileId: 'file_a', versionId: 'ver_a', tenantId: 'tenant_b' }),
    );
    expect(crossTenantReplacement).toMatchObject({
      status: 'success',
      identity: { fileId: 'file_a', versionId: 'ver_a', tenantId: 'tenant_a' },
    });
    expect(seenAdvisoryContexts[0]).toMatchObject({
      expectedTenantId: 'tenant_a',
      envelopeTenantId: 'tenant_b',
      force: false,
    });
    expect(scopedReplacement.requests).toHaveLength(1);

    // Valid envelope omitting tenantId still succeeds once authoritative DB confirms ownership.
    const omittedLabel = await dispatcher.dispatch({ fileId: 'file_a', versionId: 'ver_a' });
    expect(omittedLabel).toMatchObject({ status: 'success', identity: { fileId: 'file_a', tenantId: 'tenant_a' } });
    expect(requests).toHaveLength(1);

    // Authorizer omitting tenantId under an expected tenant scope fails closed.
    const missingVerifiedTenant = createDispatcher(() => jsonResponse({ outcome: { status: 'duplicate' } }), {
      tenantId: 'tenant_a',
      authorizeJob: () => ({ authorized: true }),
    });
    expect(
      await missingVerifiedTenant.dispatcher.dispatch(makeEnvelope({ fileId: 'file_a', versionId: 'ver_a' })),
    ).toMatchObject({ status: 'terminal', reason: 'scope-mismatch' });
    expect(missingVerifiedTenant.requests).toHaveLength(0);

    // Per-call tenantId requires authorizeJob even under trustProducerEnvelopes (fails closed without calling container).
    const noAuthorizer = createDispatcher(() => jsonResponse({ outcome: { status: 'duplicate' } }), {
      trustProducerEnvelopes: true,
    });
    expect(await noAuthorizer.dispatcher.dispatch(makeEnvelope(), { tenantId: 'tenant_a' })).toMatchObject({
      status: 'retryable',
      reason: 'authorization-error',
    });
    expect(noAuthorizer.requests).toHaveLength(0);

    // Authoritative tenantId supports FileFn's full string space (>512 chars and control characters) with exact comparison.
    const longTenantId = `tenant\twith\ncontrol-${'t'.repeat(600)}`;
    const longTenantDispatcher = createDispatcher(() => jsonResponse({ outcome: { status: 'duplicate' } }), {
      tenantId: longTenantId,
      authorizeJob: () => ({ authorized: true, tenantId: longTenantId }),
    });
    expect(await longTenantDispatcher.dispatcher.dispatch(makeEnvelope())).toMatchObject({
      status: 'success',
      identity: { tenantId: longTenantId },
    });
    const longTenantMismatch = createDispatcher(() => jsonResponse({ outcome: { status: 'duplicate' } }), {
      tenantId: longTenantId,
      authorizeJob: () => ({ authorized: true, tenantId: `${longTenantId}-other` }),
    });
    expect(await longTenantMismatch.dispatcher.dispatch(makeEnvelope())).toMatchObject({
      status: 'terminal',
      reason: 'scope-mismatch',
    });
    expect(longTenantMismatch.requests).toHaveLength(0);

    // Unscoped dispatcher with authorizeJob supports per-call tenantId and treats envelope tenantId as advisory.
    const perCall = createDispatcher(() => jsonResponse({ outcome: { status: 'duplicate' } }), {
      authorizeJob: authorizeFromDb,
    });
    expect(
      await perCall.dispatcher.dispatch(makeEnvelope({ fileId: 'file_b', versionId: 'ver_b', tenantId: 'tenant_a' }), {
        tenantId: 'tenant_a',
      }),
    ).toMatchObject({ status: 'terminal', reason: 'scope-mismatch' });
    expect(
      await perCall.dispatcher.dispatch(makeEnvelope({ fileId: 'file_a', versionId: 'ver_a', tenantId: 'tenant_b' })),
    ).toMatchObject({ status: 'success', identity: { fileId: 'file_a', tenantId: 'tenant_a' } });
    expect(
      await perCall.dispatcher.dispatch(makeEnvelope({ fileId: 'file_a', versionId: 'ver_a', tenantId: 'tenant_a' }), {
        tenantId: 'tenant_a',
      }),
    ).toMatchObject({ status: 'success', identity: { tenantId: 'tenant_a' } });
    expect(perCall.requests).toHaveLength(2);

    // Forced processing is bound to explicit host authorization: fail closed without authorizeJob or without allowForce: true.
    expect(await noAuthorizer.dispatcher.dispatch(makeEnvelope({ force: true }))).toMatchObject({
      status: 'retryable',
      reason: 'authorization-error',
    });
    expect(noAuthorizer.requests).toHaveLength(0);

    const forceOmitted = createDispatcher(() => jsonResponse({ outcome: { status: 'duplicate' } }), {
      tenantId: 'tenant_a',
      authorizeJob: authorizeFromDb,
    });
    expect(
      await forceOmitted.dispatcher.dispatch(makeEnvelope({ fileId: 'file_a', versionId: 'ver_a', force: true })),
    ).toMatchObject({
      status: 'terminal',
      reason: 'authorization-denied',
      identity: { fileId: 'file_a', versionId: 'ver_a', tenantId: 'tenant_a' },
    });
    expect(forceOmitted.requests).toHaveLength(0);

    const forceDenied = createDispatcher(() => jsonResponse({ outcome: { status: 'duplicate' } }), {
      authorizeJob: () => ({ authorized: true, tenantId: 'tenant_a', allowForce: false }),
    });
    expect(await forceDenied.dispatcher.dispatch(makeEnvelope({ force: true }))).toMatchObject({
      status: 'terminal',
      reason: 'authorization-denied',
    });
    expect(forceDenied.requests).toHaveLength(0);

    const forceInvalidFlag = createDispatcher(() => jsonResponse({ outcome: { status: 'duplicate' } }), {
      authorizeJob: () => ({ authorized: true, allowForce: 'yes' as unknown as boolean }),
    });
    expect(await forceInvalidFlag.dispatcher.dispatch(makeEnvelope({ force: true }))).toMatchObject({
      status: 'retryable',
      reason: 'authorization-error',
    });
    expect(forceInvalidFlag.requests).toHaveLength(0);

    // Forced processing requires a stable idempotencyKey (from envelope or authorizer) so retries never mint fresh nonces.
    const forceNoKey = createDispatcher(() => jsonResponse({ outcome: { status: 'duplicate' } }), {
      authorizeJob: () => ({ authorized: true, tenantId: 'tenant_a', allowForce: true }),
    });
    expect(
      await forceNoKey.dispatcher.dispatch({ fileId: 'file_a', versionId: 'ver_a', force: true }),
    ).toMatchObject({
      status: 'terminal',
      reason: 'invalid-envelope',
      identity: { fileId: 'file_a', versionId: 'ver_a', tenantId: 'tenant_a' },
    });
    expect(
      await forceNoKey.dispatcher.dispatch({
        fileId: 'file_a',
        versionId: 'ver_a',
        idempotencyKey: 'k'.repeat(600),
        force: true,
      }),
    ).toMatchObject({ status: 'terminal', reason: 'invalid-envelope' });
    expect(forceNoKey.requests).toHaveLength(0);

    // Host authorizer can supply an authoritative idempotencyKey for forced jobs, preserved across redeliveries.
    const forceHostKey = createDispatcher(() => jsonResponse({ outcome: { status: 'duplicate' } }), {
      authorizeJob: () => ({
        authorized: true,
        tenantId: 'tenant_a',
        allowForce: true,
        idempotencyKey: 'host-derived-force-key-1',
      }),
    });
    const forceAttempt1 = await forceHostKey.dispatcher.dispatch(
      { fileId: 'file_a', versionId: 'ver_a', force: true },
      { attempts: 1 },
    );
    const forceAttempt2 = await forceHostKey.dispatcher.dispatch(
      { fileId: 'file_a', versionId: 'ver_a', force: true },
      { attempts: 2 },
    );
    expect(forceAttempt1).toMatchObject({
      status: 'success',
      identity: { idempotencyKey: 'host-derived-force-key-1', tenantId: 'tenant_a', attempts: 1 },
    });
    expect(forceAttempt2).toMatchObject({
      status: 'success',
      identity: { idempotencyKey: 'host-derived-force-key-1', tenantId: 'tenant_a', attempts: 2 },
    });
    expect(forceHostKey.requests.map((r) => (r.bodyJson as { job: ProcessingJobEnvelope }).job)).toEqual([
      { fileId: 'file_a', versionId: 'ver_a', idempotencyKey: 'host-derived-force-key-1', force: true },
      { fileId: 'file_a', versionId: 'ver_a', idempotencyKey: 'host-derived-force-key-1', force: true },
    ]);

    const invalidAuthKey = createDispatcher(() => jsonResponse({ outcome: { status: 'duplicate' } }), {
      authorizeJob: () => ({ authorized: true, allowForce: true, idempotencyKey: '' }),
    });
    expect(
      await invalidAuthKey.dispatcher.dispatch({ fileId: 'file_a', versionId: 'ver_a', force: true }),
    ).toMatchObject({ status: 'retryable', reason: 'authorization-error' });
    expect(invalidAuthKey.requests).toHaveLength(0);

    const oversizedAuthKey = createDispatcher(() => jsonResponse({ outcome: { status: 'duplicate' } }), {
      maxBodyBytes: 1_024,
      authorizeJob: () => ({ authorized: true, allowForce: true, idempotencyKey: 'k'.repeat(500) }),
    });
    expect(
      await oversizedAuthKey.dispatcher.dispatch({
        fileId: 'f'.repeat(400),
        versionId: 'v'.repeat(400),
        force: true,
      }),
    ).toMatchObject({ status: 'terminal', reason: 'payload-too-large' });
    expect(oversizedAuthKey.requests).toHaveLength(0);

    // Authorizer returning allowForce: true on a non-forced job does not upgrade the job to force: true.
    const forceAllowedNonForced = createDispatcher(() => jsonResponse({ outcome: { status: 'duplicate' } }), {
      authorizeJob: (ctx) => {
        expect(ctx.force).toBe(false);
        return { authorized: true, tenantId: 'tenant_a', allowForce: true };
      },
    });
    expect(await forceAllowedNonForced.dispatcher.dispatch(makeEnvelope())).toMatchObject({
      status: 'success',
      identity: { tenantId: 'tenant_a' },
    });
    expect((forceAllowedNonForced.requests[0].bodyJson as { job: ProcessingJobEnvelope }).job.force).toBeUndefined();

    // Transient authorizer failure retries without leaking raw error details; hung authorizer respects timeoutMs.
    const dbFailure = createDispatcher(() => jsonResponse({ outcome: { status: 'duplicate' } }), {
      authorizeJob: async () => {
        throw new Error(`db password ${TEST_TOKEN}`);
      },
    });
    const dbErrResult = await dbFailure.dispatcher.dispatch(makeEnvelope());
    expect(dbErrResult).toMatchObject({ status: 'retryable', reason: 'authorization-error' });
    expect(dbErrResult.status === 'retryable' ? dbErrResult.message : '').not.toContain(TEST_TOKEN);

    const retryableDeny = createDispatcher(() => jsonResponse({ outcome: { status: 'duplicate' } }), {
      authorizeJob: () => ({ authorized: false, retryable: true, message: 'db busy' }),
    });
    expect(await retryableDeny.dispatcher.dispatch(makeEnvelope())).toMatchObject({
      status: 'retryable',
      reason: 'authorization-error',
      message: 'db busy',
    });

    const explicitDeny = createDispatcher(() => jsonResponse({ outcome: { status: 'duplicate' } }), {
      authorizeJob: () => ({ authorized: false }),
    });
    expect(await explicitDeny.dispatcher.dispatch(makeEnvelope())).toMatchObject({
      status: 'terminal',
      reason: 'authorization-denied',
    });

    const hungAuth = createDispatcher(() => jsonResponse({ outcome: { status: 'duplicate' } }), {
      timeoutMs: 20,
      authorizeJob: () => new Promise(() => {}),
    });
    expect(await hungAuth.dispatcher.dispatch(makeEnvelope())).toMatchObject({
      status: 'retryable',
      reason: 'timeout',
    });
  });

  it.each([
    ['missing container binding', { container: undefined as never, token: TEST_TOKEN, trustProducerEnvelopes: true }],
    ['missing token without allowUnauthenticated', { container: createFakeContainer(() => jsonResponse({})).binding, trustProducerEnvelopes: true }],
    ['missing authorizeJob without trustProducerEnvelopes', { container: createFakeContainer(() => jsonResponse({})).binding, token: TEST_TOKEN }],
    ['trustProducerEnvelopes false without authorizeJob', { container: createFakeContainer(() => jsonResponse({})).binding, token: TEST_TOKEN, trustProducerEnvelopes: false }],
    ['non-boolean trustProducerEnvelopes', { container: createFakeContainer(() => jsonResponse({})).binding, token: TEST_TOKEN, trustProducerEnvelopes: 'yes' as never }],
    ['blank token', { container: createFakeContainer(() => jsonResponse({})).binding, token: '   ', trustProducerEnvelopes: true }],
    ['token with CRLF', { container: createFakeContainer(() => jsonResponse({})).binding, token: 'test\r\nX-Injected: 1', trustProducerEnvelopes: true }],
    ['non-http baseUrl', { container: createFakeContainer(() => jsonResponse({})).binding, token: TEST_TOKEN, trustProducerEnvelopes: true, baseUrl: 'file:///etc/passwd' }],
    ['baseUrl with credentials', { container: createFakeContainer(() => jsonResponse({})).binding, token: TEST_TOKEN, trustProducerEnvelopes: true, baseUrl: Object.assign(new URL('https://container'), { username: 'test-user', password: 'test-password' }).href }],
    ['baseUrl with query', { container: createFakeContainer(() => jsonResponse({})).binding, token: TEST_TOKEN, trustProducerEnvelopes: true, baseUrl: 'http://container?foo=bar' }],
    ['baseUrl with fragment', { container: createFakeContainer(() => jsonResponse({})).binding, token: TEST_TOKEN, trustProducerEnvelopes: true, baseUrl: 'http://container#frag' }],
    ['empty tenantId', { container: createFakeContainer(() => jsonResponse({})).binding, token: TEST_TOKEN, tenantId: '', authorizeJob: () => ({ authorized: true }) }],
    ['tenantId without authorizeJob', { container: createFakeContainer(() => jsonResponse({})).binding, token: TEST_TOKEN, tenantId: 'tenant_a', trustProducerEnvelopes: true }],
    ['non-function authorizeJob', { container: createFakeContainer(() => jsonResponse({})).binding, token: TEST_TOKEN, authorizeJob: 'yes' as never }],
    ['delay above Cloudflare max', { container: createFakeContainer(() => jsonResponse({})).binding, token: TEST_TOKEN, trustProducerEnvelopes: true, defaultRetryDelaySeconds: MAX_DISPATCH_RETRY_DELAY_SECONDS + 1 }],
    ['default delay above maxRetryDelaySeconds', { container: createFakeContainer(() => jsonResponse({})).binding, token: TEST_TOKEN, trustProducerEnvelopes: true, defaultRetryDelaySeconds: 60, maxRetryDelaySeconds: 30 }],
    ['maxBodyBytes too small', { container: createFakeContainer(() => jsonResponse({})).binding, token: TEST_TOKEN, trustProducerEnvelopes: true, maxBodyBytes: 128 }],
    ['maxDiagnosticStreamBytes below maxResponseBytes', { container: createFakeContainer(() => jsonResponse({})).binding, token: TEST_TOKEN, trustProducerEnvelopes: true, maxResponseBytes: 4_096, maxDiagnosticStreamBytes: 2_048 }],
    ['timeoutMs zero', { container: createFakeContainer(() => jsonResponse({})).binding, token: TEST_TOKEN, trustProducerEnvelopes: true, timeoutMs: 0 }],
  ])('rejects invalid dispatcher configuration (%s)', (_label, opts) => {
    expect(() => createProcessingContainerDispatcher(opts)).toThrow('FILEFN_QUEUE_DISPATCH_CONFIG_INVALID');
  });

  it('exports a Workers-safe module with no Node or processor dependencies', () => {
    expect(cloudflareQueues.createProcessingContainerDispatcher).toBe(createProcessingContainerDispatcher);
    expect(cloudflareQueues.parseProcessingJobEnvelope).toBe(parseProcessingJobEnvelope);
    expect(cloudflareQueues.DEFAULT_DISPATCH_MAX_DIAGNOSTIC_STREAM_BYTES).toBe(DEFAULT_DISPATCH_MAX_DIAGNOSTIC_STREAM_BYTES);

    const manifest = JSON.parse(readFileSync(resolve(packageDir, 'package.json'), 'utf8'));
    expect(manifest.exports['./queues/dispatch']).toEqual({
      types: './dist/queues/dispatch.d.ts',
      default: './dist/queues/dispatch.js',
    });

    const source = readFileSync(resolve(packageDir, 'src/queues/dispatch.ts'), 'utf8');
    expect(source).not.toMatch(/from\s+['"]node:/);
    expect(source).not.toMatch(/from\s+['"](sharp|tesseract\.js)['"]/);
  });
});
