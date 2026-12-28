import { describe, expect, it, vi } from 'vitest';
import * as cloudflare from '../src/queues/cloudflare.js';
import { createProcessingQueueConsumer, type ProcessingQueueMessage } from '../src/queues/consumer.js';
import { createProcessingContainerDispatcher, type ProcessingJobAuthorizer } from '../src/queues/dispatch.js';

type SentRequest = { job: Record<string, unknown>; attempts: number };

const jobFor = (name: string) => ({ fileId: `test-file-${name}`, versionId: `test-version-${name}`, jobId: `test-job-${name}` });
const outcome = (value: Record<string, unknown>) => Response.json({ outcome: value });
const completed = () => outcome({ status: 'completed', artifactsCreated: 1, skippedProcessors: [] });
const busy = () => Response.json(
  { error: { code: 'FILEFN_CONTAINER_BUSY', message: 'test busy' } },
  { status: 503, headers: { 'retry-after': '45' } },
);

/** A fake Workers message that records its settlements in order. */
function fakeMessage(body: unknown, attempts = 1) {
  const settlements: unknown[] = [];
  const message = {
    body,
    attempts,
    ack: vi.fn(() => { settlements.push('ack'); }),
    retry: vi.fn((options?: { delaySeconds?: number }) => { settlements.push(options); }),
  } satisfies ProcessingQueueMessage;
  return { ...message, settlements };
}

/** The real dispatcher over a fake container, with a host that picks the run key per file version. */
function setup(respond: (request: SentRequest) => Response | Promise<Response>, authorizeJob?: ProcessingJobAuthorizer) {
  const sent: SentRequest[] = [];
  const dispatcher = createProcessingContainerDispatcher({
    allowUnauthenticated: true,
    authorizeJob: authorizeJob ?? (({ fileId, versionId }) => ({ authorized: true, idempotencyKey: `test-run:${fileId}:${versionId}` })),
    container: {
      async fetch(_url, init) {
        const request = JSON.parse(String(init.body)) as SentRequest;
        sent.push(request);
        return respond(request);
      },
    },
  });
  return { sent, dispatcher, consumer: createProcessingQueueConsumer(dispatcher) };
}

describe('processing queue consumer', () => {
  it('is exported from the Workers entry point', () => {
    expect(cloudflare.createProcessingQueueConsumer).toBe(createProcessingQueueConsumer);
  });

  it('refuses a missing dispatcher at creation', () => {
    expect(() => createProcessingQueueConsumer(undefined as never)).toThrow('FILEFN_QUEUE_CONSUMER_CONFIG_INVALID');
    expect(() => createProcessingQueueConsumer({} as never)).toThrow('FILEFN_QUEUE_CONSUMER_CONFIG_INVALID');
  });

  it('settles every message of a mixed batch once, by its own result', async () => {
    const responses: Record<string, () => Response> = {
      completed,
      duplicate: () => outcome({ status: 'duplicate' }),
      busy,
      retry: () => outcome({ status: 'retry', errors: ['test retry'] }),
      failed: () => outcome({ status: 'failed', errors: ['test failure'] }),
      dropped: () => outcome({ status: 'dropped', reason: 'version-deleted' }),
      unreachable: () => { throw new Error('test transport failure'); },
      malformed: () => new Response('not json'),
      last: completed,
    };
    const { consumer, sent } = setup(({ job }) => responses[String(job.fileId).replace('test-file-', '')]());
    const messages = Object.keys(responses).map((name) => fakeMessage(jobFor(name)));
    const invalid = fakeMessage('test-not-a-job');

    await consumer.queue({ messages: [invalid, ...messages] });

    expect(invalid.settlements).toEqual(['ack']);
    expect(Object.fromEntries(Object.keys(responses).map((name, index) => [name, messages[index].settlements]))).toEqual({
      completed: ['ack'],
      duplicate: ['ack'],
      busy: [{ delaySeconds: 45 }],
      retry: [{ delaySeconds: 30 }],
      failed: ['ack'],
      dropped: ['ack'],
      unreachable: [{ delaySeconds: 30 }],
      malformed: [{ delaySeconds: 30 }],
      last: ['ack'],
    });
    expect(sent.map(({ job }) => job.fileId)).toEqual(messages.map(({ body }) => (body as { fileId: string }).fileId));
  });

  it('acknowledges a final denial and retries a temporary one without calling the container', async () => {
    const { consumer, sent } = setup(completed, ({ fileId }) => ({ authorized: false, retryable: fileId === 'test-file-later' }));
    const denied = fakeMessage(jobFor('denied'));
    const later = fakeMessage(jobFor('later'));
    await consumer.queue({ messages: [denied, later] });
    expect(denied.settlements).toEqual(['ack']);
    expect(later.settlements).toEqual([{ delaySeconds: 30 }]);
    expect(sent).toEqual([]);
  });

  it('keeps the job identity and run key when a message is redelivered', async () => {
    const { consumer, sent } = setup(({ attempts }) => (attempts === 1 ? busy() : completed()));
    const body = { ...jobFor('again'), idempotencyKey: 'test-untrusted-key', requestId: 'test-request' };
    const original = structuredClone(body);
    const first = fakeMessage(body, 1);
    await consumer.queue({ messages: [first] });
    const second = fakeMessage(body, 2);
    await consumer.queue({ messages: [second] });

    expect(first.settlements).toEqual([{ delaySeconds: 45 }]);
    expect(second.settlements).toEqual(['ack']);
    expect(body).toEqual(original);
    expect(sent.map(({ attempts }) => attempts)).toEqual([1, 2]);
    expect(sent[0].job).toMatchObject({ ...jobFor('again'), idempotencyKey: 'test-run:test-file-again:test-version-again' });
    expect(sent[1].job).toEqual(sent[0].job);
  });

  it('runs duplicate deliveries in one batch in turn and settles each', async () => {
    const finished = new Set<unknown>();
    let running = 0;
    const { consumer, sent } = setup(async ({ job }) => {
      expect(++running).toBe(1);
      await new Promise((resolve) => setTimeout(resolve, 0));
      running--;
      if (finished.has(job.idempotencyKey)) return outcome({ status: 'duplicate' });
      finished.add(job.idempotencyKey);
      return completed();
    });
    const deliveries = [fakeMessage(jobFor('twice')), fakeMessage(jobFor('twice'))];
    await consumer.queue({ messages: deliveries });
    expect(deliveries.map(({ settlements }) => settlements)).toEqual([['ack'], ['ack']]);
    expect(sent).toHaveLength(2);
    expect(finished.size).toBe(1);
  });

  it('retries only the message whose dispatch throws or returns no known result', async () => {
    const { dispatcher } = setup(completed);
    const consumer = createProcessingQueueConsumer({
      async dispatch(envelope, delivery) {
        const { fileId } = envelope as { fileId: string };
        if (fileId === 'test-file-throws') throw new Error('test dispatch failure');
        if (fileId === 'test-file-unknown') return { status: 'unknown' } as never;
        return dispatcher.dispatch(envelope, delivery);
      },
    });
    const messages = ['before', 'throws', 'unknown', 'after'].map((name) => fakeMessage(jobFor(name)));
    await consumer.queue({ messages });
    expect(messages.map(({ settlements }) => settlements)).toEqual([
      ['ack'], [{ delaySeconds: 30 }], [{ delaySeconds: 30 }], ['ack'],
    ]);
  });

  it('settles each message before the next one starts', async () => {
    const first = fakeMessage(jobFor('first'));
    const { consumer } = setup(({ job }) => {
      if (job.fileId === 'test-file-second') expect(first.settlements).toEqual(['ack']);
      return completed();
    });
    const second = fakeMessage(jobFor('second'));
    await consumer.queue({ messages: [first, second] });
    expect(second.settlements).toEqual(['ack']);
  });

  it('never settles a message twice when the queue refuses, finishes the batch and then rejects', async () => {
    const { consumer } = setup(({ job }) => (job.fileId === 'test-file-retry' ? busy() : completed()));
    const refused = new Error('test settlement refused');
    const ack = fakeMessage(jobFor('ack'));
    ack.ack.mockImplementation(() => { throw refused; });
    const retry = fakeMessage(jobFor('retry'));
    retry.retry.mockImplementation(() => { throw refused; });
    const last = fakeMessage(jobFor('last'));

    await expect(consumer.queue({ messages: [ack, retry, last] })).rejects.toMatchObject({
      name: 'AggregateError',
      errors: [refused, refused],
      message: expect.stringContaining('FILEFN_QUEUE_SETTLEMENT_FAILED'),
    });
    expect([ack.ack, ack.retry, retry.ack, retry.retry].map((settle) => settle.mock.calls.length)).toEqual([1, 0, 0, 1]);
    expect(last.settlements).toEqual(['ack']);
  });
});
