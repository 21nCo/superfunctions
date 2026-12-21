import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import * as cloudflareQueues from '../src/queues/cloudflare.js';
import {
  createProcessingContainerDispatcher,
  DEFAULT_CONTAINER_BASE_URL,
  DEFAULT_DISPATCH_RETRY_DELAY_SECONDS,
  MAX_DISPATCH_ATTEMPTS,
  MAX_DISPATCH_RETRY_DELAY_SECONDS,
  parseProcessingJobEnvelope,
  type ContainerFetchResponse,
  type ProcessingContainerBinding,
  type ProcessingContainerDispatcherOptions,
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
  const dispatcher = createProcessingContainerDispatcher({
    container: fake.binding,
    token: TEST_TOKEN,
    ...options,
  });
  return { dispatcher, ...fake };
}

describe('processing container dispatcher: success and identity preservation', () => {
  it('dispatches an authorized FILE-6/9 envelope preserving identity, attempt and headers', async () => {
    const { dispatcher, requests } = createDispatcher((req) => {
      expect(req.headers.authorization).toBe(`Bearer ${TEST_TOKEN}`);
      return jsonResponse({
        outcome: {
          status: 'completed',
          artifactsCreated: 2,
          skippedProcessors: [{ processor: 'thumbnail', instance: 1 }],
        },
      });
    }, { tenantId: 'tenant_a' });

    const envelope = makeEnvelope({ force: true });
    // Destructure dispatch to verify it does not rely on `this`.
    const { dispatch } = dispatcher;
    const result = await dispatch(envelope, { attempts: 3 });

    expect(dispatcher.endpoint).toBe(`${DEFAULT_CONTAINER_BASE_URL}/jobs`);
    expect(requests).toHaveLength(1);
    expect(requests[0].url).toBe('http://container/jobs');
    expect(requests[0].method).toBe('POST');
    expect(requests[0].redirect).toBe('manual');
    expect(requests[0].headers['content-type']).toBe('application/json');
    expect(requests[0].headers.accept).toBe('application/json');
    expect(requests[0].bodyJson).toEqual({ job: envelope, attempts: 3 });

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

  it('supports explicit unauthenticated bindings and custom baseUrl paths', async () => {
    const fake = createFakeContainer(() => jsonResponse({ outcome: { status: 'duplicate' } }));
    const dispatcher = createProcessingContainerDispatcher({
      container: fake.binding,
      baseUrl: 'https://processing.internal/region-eu///',
      allowUnauthenticated: true,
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
      identity: { fileId: 'file_1', versionId: 'ver_1', jobId: 'job_1', tenantId: 'tenant_a', attempts: 2 },
    });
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
    ['200 oversized response body', () => jsonResponse({ outcome: { status: 'retry', errors: ['x'.repeat(2048)] } })],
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
  });

  it('cancels oversized streamed responses early and handles minimal non-stream or invalid binding responses', async () => {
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

    // Minimal ContainerFetchResponse without a ReadableStream body (uses text() fallback).
    const minimal = createDispatcher(() => ({
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      body: null,
      text: async () => JSON.stringify({ outcome: { status: 'duplicate' } }),
    }));
    expect(await minimal.dispatcher.dispatch(makeEnvelope())).toMatchObject({
      status: 'success',
      httpStatus: 200,
      outcome: { status: 'duplicate' },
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
      identity: { fileId: 'file_1', versionId: 'ver_1', jobId: 'job_1', tenantId: 'tenant_a', attempts: 4 },
    });
    expect(result.status).toBe('terminal');
  });

  it('rejects oversized serialized payloads before calling the container', async () => {
    const { dispatcher, requests } = createDispatcher(() => jsonResponse({ outcome: { status: 'duplicate' } }), {
      maxBodyBytes: 1_024,
    });
    const largeEnvelope = makeEnvelope({
      storageKey: 'a'.repeat(1_200),
    });

    const result = await dispatcher.dispatch(largeEnvelope);

    expect(result).toMatchObject({
      status: 'terminal',
      reason: 'payload-too-large',
      identity: { fileId: 'file_1', versionId: 'ver_1', attempts: 1 },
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
    ['empty idempotencyKey', { fileId: 'file_1', versionId: 'ver_1', idempotencyKey: '' }, undefined],
    ['non-string jobId', { fileId: 'file_1', versionId: 'ver_1', jobId: 42 }, undefined],
    ['blank tenantId', { fileId: 'file_1', versionId: 'ver_1', tenantId: '  ' }, undefined],
    ['negative size', { fileId: 'file_1', versionId: 'ver_1', size: -1 }, undefined],
    ['fractional size', { fileId: 'file_1', versionId: 'ver_1', size: 1.5 }, undefined],
    ['non-boolean force', { fileId: 'file_1', versionId: 'ver_1', force: 'true' }, undefined],
    ['newline in fileName', { fileId: 'file_1', versionId: 'ver_1', fileName: 'a\nb.png' }, undefined],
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

  it('enforces host-selected tenantId scope fail-closed without calling the container', async () => {
    const { dispatcher, requests } = createDispatcher(() => jsonResponse({ outcome: { status: 'duplicate' } }), {
      tenantId: 'tenant_a',
    });

    const wrongTenant = await dispatcher.dispatch(makeEnvelope({ tenantId: 'tenant_b' }));
    const missingTenant = await dispatcher.dispatch({ fileId: 'file_1', versionId: 'ver_1' });
    const conflictingCallScope = await dispatcher.dispatch(makeEnvelope({ tenantId: 'tenant_a' }), {
      tenantId: 'tenant_b',
    });

    expect(wrongTenant).toMatchObject({ status: 'terminal', reason: 'scope-mismatch', identity: { tenantId: 'tenant_b' } });
    expect(missingTenant).toMatchObject({ status: 'terminal', reason: 'scope-mismatch', identity: { fileId: 'file_1' } });
    expect(conflictingCallScope).toMatchObject({ status: 'terminal', reason: 'scope-mismatch' });
    expect(requests).toHaveLength(0);

    // Per-call host-selected tenantId also enforces fail-closed scope on an unscoped dispatcher.
    const unscoped = createDispatcher(() => jsonResponse({ outcome: { status: 'duplicate' } }));
    const callMismatch = await unscoped.dispatcher.dispatch(makeEnvelope({ tenantId: 'tenant_b' }), {
      tenantId: 'tenant_a',
    });
    expect(callMismatch).toMatchObject({ status: 'terminal', reason: 'scope-mismatch' });
    expect(unscoped.requests).toHaveLength(0);

    const callMatch = await unscoped.dispatcher.dispatch(makeEnvelope({ tenantId: 'tenant_a' }), {
      tenantId: 'tenant_a',
    });
    expect(callMatch).toMatchObject({ status: 'success', identity: { tenantId: 'tenant_a' } });
    expect(unscoped.requests).toHaveLength(1);
  });

  it.each([
    ['missing container binding', { container: undefined as never, token: TEST_TOKEN }],
    ['missing token without allowUnauthenticated', { container: createFakeContainer(() => jsonResponse({})).binding }],
    ['blank token', { container: createFakeContainer(() => jsonResponse({})).binding, token: '   ' }],
    ['token with CRLF', { container: createFakeContainer(() => jsonResponse({})).binding, token: 'test\r\nX-Injected: 1' }],
    ['non-http baseUrl', { container: createFakeContainer(() => jsonResponse({})).binding, token: TEST_TOKEN, baseUrl: 'file:///etc/passwd' }],
    ['baseUrl with credentials', { container: createFakeContainer(() => jsonResponse({})).binding, token: TEST_TOKEN, baseUrl: Object.assign(new URL('https://container'), { username: 'test-user', password: 'test-password' }).href }],
    ['baseUrl with query', { container: createFakeContainer(() => jsonResponse({})).binding, token: TEST_TOKEN, baseUrl: 'http://container?foo=bar' }],
    ['baseUrl with fragment', { container: createFakeContainer(() => jsonResponse({})).binding, token: TEST_TOKEN, baseUrl: 'http://container#frag' }],
    ['blank tenantId', { container: createFakeContainer(() => jsonResponse({})).binding, token: TEST_TOKEN, tenantId: ' ' }],
    ['delay above Cloudflare max', { container: createFakeContainer(() => jsonResponse({})).binding, token: TEST_TOKEN, defaultRetryDelaySeconds: MAX_DISPATCH_RETRY_DELAY_SECONDS + 1 }],
    ['default delay above maxRetryDelaySeconds', { container: createFakeContainer(() => jsonResponse({})).binding, token: TEST_TOKEN, defaultRetryDelaySeconds: 60, maxRetryDelaySeconds: 30 }],
    ['maxBodyBytes too small', { container: createFakeContainer(() => jsonResponse({})).binding, token: TEST_TOKEN, maxBodyBytes: 128 }],
    ['timeoutMs zero', { container: createFakeContainer(() => jsonResponse({})).binding, token: TEST_TOKEN, timeoutMs: 0 }],
  ])('rejects invalid dispatcher configuration (%s)', (_label, opts) => {
    expect(() => createProcessingContainerDispatcher(opts)).toThrow('FILEFN_QUEUE_DISPATCH_CONFIG_INVALID');
  });

  it('exports a Workers-safe module with no Node or processor dependencies', () => {
    expect(cloudflareQueues.createProcessingContainerDispatcher).toBe(createProcessingContainerDispatcher);
    expect(cloudflareQueues.parseProcessingJobEnvelope).toBe(parseProcessingJobEnvelope);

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
