import { describe, expect, it, vi } from 'vitest';
import {
  createProcessingContainerDispatcher,
  JOB_OUTCOME_RESPONSE_BYTES,
  type ContainerFetchResponse,
  type ProcessingContainerDispatcherOptions,
} from '../src/queues/dispatch.js';
import { createProcessingContainerDispatcher as cloudflareDispatch } from '../src/queues/cloudflare.js';

const job = { fileId: 'test-file', versionId: 'test-version', jobId: 'test-job', requestId: 'test-request' };
const duplicate = { outcome: { status: 'duplicate' } };
const containerError = { error: { code: 'TEST_CONTAINER_ERROR', message: 'test error' } };
const rejection = (code: string) => ({ error: { ...containerError.error, code } });
const encoder = new TextEncoder();
const never = () => new Promise<never>(() => {});

function setup(
  fetch: (url: string, init: RequestInit) => Promise<ContainerFetchResponse>,
  options: Partial<ProcessingContainerDispatcherOptions> = {},
) {
  return createProcessingContainerDispatcher({ container: { fetch }, trustProducer: true, allowUnauthenticated: true, ...options } as ProcessingContainerDispatcherOptions);
}

function streaming(body: ReadableStream<Uint8Array>) {
  return { status: 200, headers: new Headers(), body };
}

function boundedText(readBoundedText: NonNullable<ContainerFetchResponse['readBoundedText']>) {
  return { status: 200, headers: new Headers(), readBoundedText, cancel: async () => {} };
}

describe('processing container dispatch', () => {
  it('re-exports the dispatcher from the Workers producer entry point', () => {
    expect(cloudflareDispatch).toBe(createProcessingContainerDispatcher);
  });

  it('sends the authorized identity, run key and attempt and preserves them in success', async () => {
    const authorizeJob = vi.fn(() => ({ authorized: true as const, idempotencyKey: 'test-approved-run', force: true, tenantId: 'test-tenant' }));
    const fetch = vi.fn(async (_url: string, _init: RequestInit) => Response.json(duplicate));
    const { dispatch } = setup(fetch, { trustProducer: false, authorizeJob, tenantId: 'test-tenant', token: 'test-container-token' });
    const input = { ...job, force: true, tenantId: 'test-advisory-tenant', idempotencyKey: 'test-envelope-run' };
    const result = await dispatch(input, { attempts: 3 });

    const [url, init] = fetch.mock.calls[0];
    expect(url).toBe('http://container/jobs');
    expect(init).toMatchObject({ method: 'POST', redirect: 'manual' });
    expect(new Headers(init.headers).get('authorization')).toBe('Bearer test-container-token');
    expect(JSON.parse(String(init.body))).toEqual({ job: { ...job, force: true, idempotencyKey: 'test-approved-run' }, attempts: 3 });
    expect(result).toEqual({
      status: 'success', httpStatus: 200, outcome: duplicate.outcome,
      identity: { ...job, attempts: 3, force: true, idempotencyKey: 'test-approved-run', tenantId: 'test-tenant' },
    });
  });

  it('keeps concurrent deliveries independent and does not dispatch a refused delivery', async () => {
    const authorizeJob = vi.fn(async ({ attempts }: { attempts: number }) =>
      attempts === 2 ? { authorized: false as const, retryable: true } : { authorized: true as const, idempotencyKey: 'test-run' });
    const fetch = vi.fn(async () => Response.json(duplicate));
    const { dispatch } = setup(fetch, { trustProducer: false, authorizeJob });
    const results = await Promise.all([1, 2, 3].map((attempts) => dispatch(job, { attempts })));
    expect(results).toMatchObject([
      { status: 'success', identity: { attempts: 1, idempotencyKey: 'test-run' } },
      { status: 'retryable', reason: 'denied' },
      { status: 'success', identity: { attempts: 3, idempotencyKey: 'test-run' } },
    ]);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it.each([
    [200, { outcome: { status: 'retry', errors: ['test retry'] } }, 'retryable', 'container-retry'],
    [200, { outcome: { status: 'failed', errors: ['test failure'] } }, 'terminal', 'job-failed'],
    [200, { outcome: { status: 'dropped', reason: 'invalid-job' } }, 'terminal', 'job-dropped'],
    [200, { outcome: { status: 'dropped', reason: 'version-deleted' } }, 'terminal', 'job-dropped'],
    [400, rejection('FILEFN_CONTAINER_REQUEST_INVALID'), 'terminal', 'invalid-request'],
    [413, rejection('FILEFN_CONTAINER_BODY_TOO_LARGE'), 'terminal', 'payload-too-large'],
    [401, containerError, 'retryable', 'http-error'],
    [429, containerError, 'retryable', 'http-error'],
    [503, containerError, 'retryable', 'http-error'],
    [502, containerError, 'retryable', 'http-error'],
    [302, containerError, 'retryable', 'http-error'],
    [201, duplicate, 'retryable', 'invalid-response'],
    [400, null, 'retryable', 'invalid-response'],
    [200, { outcome: { status: 'paused' } }, 'retryable', 'invalid-response'],
    [200, { outcome: { status: 'completed', artifactsCreated: 1, skippedProcessors: [{ processor: 'test', instance: 0 }] } }, 'retryable', 'invalid-response'],
    [200, { outcome: { status: 'retry', errors: [42] } }, 'retryable', 'invalid-response'],
    [200, { outcome: { status: 'duplicate', truncated: 'true' } }, 'retryable', 'invalid-response'],
    [200, { outcome: { status: 'duplicate', reason: 'version-deleted' } }, 'retryable', 'invalid-response'],
    [200, { outcome: { status: 'duplicate', errors: ['test failure'] } }, 'retryable', 'invalid-response'],
    [200, { outcome: { status: 'completed', artifactsCreated: 1, skippedProcessors: [], errors: [] } }, 'retryable', 'invalid-response'],
    [200, { outcome: { status: 'completed', artifactsCreated: 1, skippedProcessors: [], reason: 'version-deleted' } }, 'retryable', 'invalid-response'],
  ])('classifies HTTP %s with body %j as %s (%s)', async (httpStatus, body, status, reason) => {
    const { dispatch } = setup(async () => Response.json(body, { status: httpStatus }));
    expect(await dispatch(job)).toMatchObject({ status, reason, httpStatus, identity: { ...job, attempts: 1 } });
  });

  it.each([
    [400, 'FILEFN_CONTAINER_JOB_ERROR'],
    [400, 'FILEFN_CONTAINER_BODY_TOO_LARGE'],
    [413, 'FILEFN_CONTAINER_REQUEST_INVALID'],
    [413, containerError.error.code],
  ])('dispatch-terminal-http-status-accepts-mismatched-error-code retries HTTP %s with %s', async (status, code) => {
    const { dispatch } = setup(async () => Response.json(rejection(code), { status }));
    expect(await dispatch(job)).toMatchObject({ status: 'retryable', reason: 'invalid-response', httpStatus: status });
  });

  it.each([
    [200, 'FILEFN_CONTAINER_JOB_ERROR'],
    [400, 'FILEFN_CONTAINER_REQUEST_INVALID'],
    [413, 'FILEFN_CONTAINER_BODY_TOO_LARGE'],
  ])('dispatch-accepts-contradictory-success-envelope retries HTTP %s with an outcome and %s', async (status, code) => {
    const { dispatch } = setup(async () => Response.json({ ...duplicate, ...rejection(code) }, { status }));
    expect(await dispatch(job)).toMatchObject({ status: 'retryable', reason: 'invalid-response', httpStatus: status });
  });

  it.each([1.5, -1, Number.MAX_SAFE_INTEGER + 1, '1.5', null])(
    'dispatch-rejects-completed-outcome-with-finite-artifact-count handles a stored run total of %s',
    async (artifactsCreated) => {
      const outcome = { status: 'completed', artifactsCreated, skippedProcessors: [{ processor: 'test', instance: 1 }] };
      const { dispatch } = setup(async () => Response.json({ outcome }));
      expect(await dispatch(job)).toMatchObject(typeof artifactsCreated === 'number'
        ? { status: 'success', outcome }
        : { status: 'retryable', reason: 'invalid-response' });
    },
  );

  it('dispatch-rejects-valid-skipped-processor-names accepts long and control-containing names', async () => {
    const outcome = { status: 'completed', artifactsCreated: 1, skippedProcessors: [{ processor: 'x'.repeat(1024) + '\t', instance: 1 }] };
    const { dispatch } = setup(async () => Response.json({ outcome }));
    expect(await dispatch(job)).toMatchObject({ status: 'success', outcome });
  });

  it('treats fetch rejection as retryable', async () => {
    const { dispatch } = setup(async () => { throw new Error('test transport failure'); });
    expect(await dispatch(job)).toMatchObject({ status: 'retryable', reason: 'network-error', identity: { ...job, attempts: 1 } });
  });

  it.each([0, 7])('dispatch-retry-cap-rejects-implicit-default caps the implicit default at %s', async (cap) => {
    const { dispatch } = setup(async () => Response.json(containerError, { status: 503 }), { maxRetryDelaySeconds: cap });
    expect(await dispatch(job)).toMatchObject({ retryAfterSeconds: cap });
  });

  it.each([
    ['4', 4],
    ['999', 10],
    ['Thu, 31 Dec 2099 23:59:59 GMT', 10],
    ['Thursday, 31-Dec-37 23:59:59 GMT', 10],
    ['Thu Dec 31 23:59:59 2037', 10],
    ['2099-12-31T23:59:59Z', 2],
    ['31 Dec 2099 23:59:59 GMT', 2],
    ['-4', 2],
  ])(
    'honors Retry-After %s within the retry cap',
    async (header, retryAfterSeconds) => {
      const { dispatch } = setup(async () => Response.json(containerError, { status: 503, headers: { 'retry-after': header } }), {
        maxRetryDelaySeconds: 10,
        defaultRetryDelaySeconds: 2,
      });
      expect(await dispatch(job)).toMatchObject({ retryAfterSeconds });
    },
  );

  it.each([
    ['invalid JSON', () => new Response('{"outcome":')],
    ['invalid UTF-8', () => new Response(new Uint8Array([0xfe]))],
    ['no stream or bounded reader', () => ({ status: 200, headers: new Headers(), text: async () => JSON.stringify(duplicate) })],
    ['bounded reader overflow', () => boundedText(async () => null)],
    ['bounded reader throws', () => boundedText(async () => { throw new Error('test read failure'); })],
    ['bounded reader returns excess UTF-8 bytes', () => boundedText(async () =>
      JSON.stringify({ outcome: { status: 'duplicate', extra: 'é'.repeat(JOB_OUTCOME_RESPONSE_BYTES / 2) } }))],
  ] as const)('response-byte-limit-after-buffering refuses %s', async (_label, response) => {
    const { dispatch } = setup(async () => response());
    expect(await dispatch(job)).toMatchObject({ status: 'retryable', reason: 'invalid-response' });
  });

  it.each([undefined, true])('refuses a bounded reader before opening it when cancel is %s', async (cancel) => {
    const readBoundedText = vi.fn(async () => JSON.stringify(duplicate));
    const response = { ...boundedText(readBoundedText), cancel } as unknown as ContainerFetchResponse;
    const { dispatch } = setup(async () => response);
    expect(await dispatch(job)).toMatchObject({ status: 'retryable', reason: 'invalid-response' });
    expect(readBoundedText).not.toHaveBeenCalled();
  });

  it.each(['malformed', 'literal replacement character'])(
    'dispatch-bounded-text-accepts-malformed-utf8 handles %s UTF-8 inside a valid outcome', async (input) => {
      const outcome = { status: 'completed', artifactsCreated: 0, skippedProcessors: [{ processor: '\ufffd', instance: 1 }] };
      const bytes = encoder.encode(JSON.stringify({ outcome }));
      if (input === 'malformed') bytes[bytes.indexOf(0xef)] = 0xfe;
      // Without a dispatcher-supplied decoder, the binding's default is lossy.
      const readBoundedText = async (maxBytes: number, _signal: AbortSignal, decoder = new TextDecoder()) =>
        bytes.length <= maxBytes ? decoder.decode(bytes) : null;
      const { dispatch } = setup(async () => boundedText(readBoundedText));
      expect(await dispatch(job)).toMatchObject(input === 'malformed'
        ? { status: 'retryable', reason: 'invalid-response' }
        : { status: 'success', outcome });
    },
  );

  it('response-byte-limit-after-buffering cancels at the first chunk over the cap', async () => {
    let reads = 0;
    const cancel = vi.fn();
    const body = new ReadableStream({
      pull(controller) {
        reads++;
        controller.enqueue(new Uint8Array(JOB_OUTCOME_RESPONSE_BYTES));
      },
      cancel,
    }, { highWaterMark: 0 });
    const { dispatch } = setup(async () => streaming(body));
    expect(await dispatch(job)).toMatchObject({ status: 'retryable', reason: 'invalid-response' });
    expect(reads).toBe(2);
    expect(cancel).toHaveBeenCalledOnce();
    expect(body.locked).toBe(false);
    expect(() => setup(never, { maxResponseBytes: JOB_OUTCOME_RESPONSE_BYTES - 1 })).toThrow();
  });

  it('dispatch-response-cleanup-blocks-known-outcome does not await cancellation', async () => {
    const cancel = vi.fn(never);
    const { dispatch } = setup(async () => streaming(new ReadableStream({
      start(controller) { controller.enqueue(new Uint8Array(JOB_OUTCOME_RESPONSE_BYTES + 1)); },
      cancel,
    })), { timeoutMs: 500 });
    expect(await dispatch(job)).toMatchObject({ status: 'retryable', reason: 'invalid-response' });
    expect(cancel).toHaveBeenCalledOnce();
  });

  it.each(['binding', 'stream', 'bounded reader', 'authorizer'] as const)(
    'dispatch-deadline-depends-on-binding settles a stalled %s',
    async (stage) => {
      const stall = vi.fn(never);
      const fetch = vi.fn(async (): Promise<ContainerFetchResponse> => {
        if (stage === 'binding') return stall();
        if (stage === 'bounded reader') return boundedText(stall);
        return streaming(new ReadableStream({ pull: stall }, { highWaterMark: 0 }));
      });
      const options: Partial<ProcessingContainerDispatcherOptions> = stage === 'authorizer'
        ? { trustProducer: false, authorizeJob: stall }
        : {};
      const { dispatch } = setup(fetch, { ...options, timeoutMs: 15 });
      vi.useFakeTimers();
      try {
        const result = dispatch(job);
        await vi.advanceTimersByTimeAsync(1);
        expect(stall).toHaveBeenCalledOnce();
        await vi.advanceTimersByTimeAsync(14);
        expect(await result).toMatchObject({ status: 'retryable', reason: 'timeout' });
        if (stage === 'authorizer') expect(fetch).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it('does not send a request when synchronous authorization exhausts the deadline', async () => {
    const timeoutMs = 15;
    let elapsed = 0;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const now = vi.spyOn(performance, 'now').mockImplementation(() => elapsed);
    try {
      const authorizeJob = () => {
        elapsed = timeoutMs;
        return { authorized: true as const, idempotencyKey: 'test-run' };
      };
      const fetch = vi.fn(async () => Response.json(duplicate));
      const { dispatch } = setup(fetch, { trustProducer: false, authorizeJob, timeoutMs });
      const result = dispatch(job);
      await vi.advanceTimersByTimeAsync(1);
      expect(fetch).not.toHaveBeenCalled();
      expect(await result).toMatchObject({ status: 'retryable', reason: 'timeout' });
    } finally {
      now.mockRestore();
      vi.useRealTimers();
    }
  });

  it('allows a ready dispatch within the minimum one-millisecond deadline', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setImmediate', 'clearImmediate'] });
    const now = vi.spyOn(performance, 'now').mockReturnValue(0);
    try {
      const fetch = vi.fn(async () => Response.json(duplicate));
      const { dispatch } = setup(fetch, { timeoutMs: 1 });
      const result = dispatch(job);
      await vi.advanceTimersByTimeAsync(1);
      expect(await result).toMatchObject({ status: 'success', outcome: duplicate.outcome });
      expect(fetch).toHaveBeenCalledOnce();
    } finally {
      now.mockRestore();
      vi.useRealTimers();
    }
  });

  it.each([false, true])('dispatch-accepts-outcome-after-deadline handles expiry during decoding: %s', async (expires) => {
    const timeoutMs = 15;
    let elapsed = 0;
    const bytes = encoder.encode(JSON.stringify(duplicate));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const now = vi.spyOn(performance, 'now').mockImplementation(() => elapsed);
    try {
      const { dispatch } = setup(async () => {
        elapsed = timeoutMs - 1;
        return boundedText(async (_limit, _signal, decoder) => {
          const text = decoder.decode(bytes);
          if (expires) elapsed = timeoutMs;
          return text;
        });
      }, { timeoutMs });
      const result = dispatch(job);
      await vi.advanceTimersByTimeAsync(1); // Run the pre-fetch yield, leaving the deadline timer pending.
      expect(await result).toMatchObject(expires
        ? { status: 'retryable', reason: 'timeout' }
        : { status: 'success', outcome: duplicate.outcome });
    } finally {
      now.mockRestore();
      vi.useRealTimers();
    }
  });

  it.each(['before authorization', 'during authorization'])(
    'dispatch-starts-fetch-after-caller-abort never sends a request when aborted %s',
    async (when) => {
      const caller = new AbortController();
      const authorizeJob = vi.fn(() => {
        caller.abort();
        return { authorized: true as const, idempotencyKey: 'test-run' };
      });
      if (when === 'before authorization') caller.abort();
      const fetch = vi.fn(never);
      const { dispatch } = setup(fetch, { trustProducer: false, authorizeJob });
      expect(await dispatch(job, { signal: caller.signal })).toMatchObject({ status: 'retryable', reason: 'aborted' });
      expect(fetch).not.toHaveBeenCalled();
      expect(authorizeJob).toHaveBeenCalledTimes(when === 'before authorization' ? 0 : 1);
    },
  );

  it('dispatch-abort-race-skips-response-cleanup cancels a body arriving in the abort turn', async () => {
    const caller = new AbortController();
    const cancel = vi.fn(never);
    const body = new ReadableStream<Uint8Array>({ cancel });
    const { dispatch } = setup(async () => {
      caller.abort();
      return streaming(body);
    });
    expect(await dispatch(job, { signal: caller.signal })).toMatchObject({ status: 'retryable', reason: 'aborted' });
    expect(cancel).toHaveBeenCalledOnce();
    expect(body.locked).toBe(false);
  });

  it.each([
    ['in the abort turn', 'aborted'],
    ['with oversized Content-Length', 'invalid-response'],
    ['when the bounded reader aborts', 'aborted'],
  ] as const)('dispatch-abort-race-skips-response-cleanup releases a bounded body %s', async (when, reason) => {
    const caller = new AbortController();
    const cancel = vi.fn(never);
    const readBoundedText = vi.fn(() => {
      caller.abort();
      return never();
    });
    const { dispatch } = setup(async () => {
      const headers = new Headers();
      if (when === 'in the abort turn') caller.abort();
      if (when === 'with oversized Content-Length') headers.set('content-length', String(JOB_OUTCOME_RESPONSE_BYTES + 1));
      return { status: 200, headers, readBoundedText, cancel };
    });
    expect(await dispatch(job, { signal: caller.signal })).toMatchObject({ status: 'retryable', reason });
    expect(readBoundedText).toHaveBeenCalledTimes(when === 'when the bounded reader aborts' ? 1 : 0);
    expect(cancel).toHaveBeenCalledOnce();
  });

  describe.each(['streamed', 'bounded text'])('with a %s body', (binding) => {
    it.each([
      ['retry-after', 'invalid-response'],
      ['retry-after', 'aborted'],
      ['content-length', 'aborted'],
    ])('dispatch-response-header-read-bypasses-cleanup releases the body on %s %s', async (header, reason) => {
      const caller = new AbortController();
      const cancel = vi.fn(never);
      const body = new ReadableStream<Uint8Array>({ cancel });
      const readBoundedText = vi.fn(never);
      const headers = {
        get(name: string) {
          if (name !== header) return null;
          if (reason === 'invalid-response') throw new Error('test header read failure');
          caller.abort();
          return null;
        },
      };
      const { dispatch } = setup(async () => binding === 'streamed'
        ? { status: 200, headers, body }
        : { status: 200, headers, readBoundedText, cancel });

      expect(await dispatch(job, { signal: caller.signal })).toMatchObject({ status: 'retryable', reason });
      expect(cancel).toHaveBeenCalledOnce();
      expect(body.locked).toBe(false);
      expect(readBoundedText).not.toHaveBeenCalled();
    });
  });

  it('releases a pending read when the caller aborts mid-stream', async () => {
    const caller = new AbortController();
    const cancel = vi.fn(never);
    const body = new ReadableStream<Uint8Array>({ pull: () => caller.abort(), cancel }, { highWaterMark: 0 });
    const { dispatch } = setup(async () => streaming(body));
    expect(await dispatch(job, { signal: caller.signal })).toMatchObject({ status: 'retryable', reason: 'aborted' });
    expect(cancel).toHaveBeenCalledOnce();
    expect(body.locked).toBe(false);
  });

  it.each([[3, 'timeout'], [undefined, 'invalid-response']] as const)(
    'dispatch-empty-stream-chunks-prevent-timeout settles endless empty chunks with timeout %s',
    async (timeoutMs, reason) => {
      const cancel = vi.fn();
      const { dispatch } = setup(async () => streaming(new ReadableStream({
        pull(controller) {
          controller.enqueue(new Uint8Array());
        },
        cancel,
      })), { timeoutMs });
      // The stream yields after each batch, so the deadline can run before the no-progress guard.
      if (timeoutMs !== undefined) vi.useFakeTimers();
      try {
        const result = dispatch(job);
        if (timeoutMs !== undefined) await vi.advanceTimersByTimeAsync(timeoutMs);
        expect(await result).toMatchObject({ status: 'retryable', reason });
        expect(cancel).toHaveBeenCalledOnce();
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it('dispatch-abort-race-retains-one-reaction-per-stream-read uses one deadline race and releases listeners', async () => {
    const caller = new AbortController();
    const add = vi.spyOn(caller.signal, 'addEventListener');
    const remove = vi.spyOn(caller.signal, 'removeEventListener');
    const race = vi.spyOn(Promise, 'race');
    const bytes = encoder.encode(JSON.stringify({ outcome: { status: 'retry', errors: ['é'.repeat(4096)] } }));
    let offset = 0;
    function trackReaderSignal(signal: AbortSignal) {
      return { add: vi.spyOn(signal, 'addEventListener'), remove: vi.spyOn(signal, 'removeEventListener') };
    }
    let readerSpies: ReturnType<typeof trackReaderSignal> | undefined;
    const { dispatch } = setup(async (_url, { signal }) => {
      readerSpies = trackReaderSignal(signal!);
      const body = new ReadableStream({
        pull(controller) {
          if (offset === bytes.length) controller.close();
          else controller.enqueue(bytes.subarray(offset, ++offset));
        },
      });
      return streaming(body);
    });
    try {
      expect(await dispatch(job, { signal: caller.signal })).toMatchObject({ status: 'retryable', reason: 'container-retry' });
      expect(offset).toBe(bytes.length);
      expect(add).toHaveBeenCalledOnce();
      expect(remove).toHaveBeenCalledWith('abort', add.mock.calls[0][1]);
      expect(readerSpies?.add).toHaveBeenCalledOnce();
      expect(readerSpies?.remove).toHaveBeenCalledWith('abort', readerSpies?.add.mock.calls[0][1]);
      expect(race).toHaveBeenCalledOnce();
    } finally {
      race.mockRestore();
    }
  });
});
