import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createProcessingContainerDispatcher,
  JOB_OUTCOME_RESPONSE_BYTES,
  type ContainerJobOutcome,
} from '@filefn/processing/queues/dispatch';
import { createJobServer, type JobServer } from '../src/server.js';

const job = { fileId: 'test-file', versionId: 'test-version' };

describe('POST /jobs outcome response budget', () => {
  let outcome: ContainerJobOutcome;
  let server: JobServer;
  let baseUrl: string;

  beforeEach(async () => {
    server = createJobServer({
      handler: { handle: async () => outcome },
      maxConcurrentJobs: 1,
      maxJobWaitMs: 100,
      maxBodyBytes: 4096,
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  });

  async function post() {
    return fetch(`${baseUrl}/jobs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ job }),
    });
  }

  it('preserves a response exactly at the byte budget including escaped and multi-byte characters', async () => {
    const error = '💾\t"';
    outcome = { status: 'retry', errors: [error] };
    outcome.errors[0] += 'x'.repeat(JOB_OUTCOME_RESPONSE_BYTES - Buffer.byteLength(JSON.stringify({ outcome })));

    const response = await post();
    expect(response.status).toBe(200);
    expect(response.headers.get('content-length')).toBe(String(JOB_OUTCOME_RESPONSE_BYTES));
    expect(await response.text()).toBe(JSON.stringify({ outcome }));
  });

  it('keeps only whole diagnostic entries that fit and reports the actual byte length', async () => {
    const first = '💾\t"'.repeat(7000);
    outcome = { status: 'failed', errors: [first, 'x'.repeat(15_000)] };

    const response = await post();
    const body = await response.text();
    expect(Number(response.headers.get('content-length'))).toBe(Buffer.byteLength(body));
    expect(Buffer.byteLength(body)).toBeLessThanOrEqual(JOB_OUTCOME_RESPONSE_BYTES);
    const compact = JSON.parse(body).outcome;
    expect(compact).toMatchObject({ status: 'failed', truncated: true });
    expect(compact.errors).toHaveLength(1);
    expect(compact.errors[0] === first).toBe(true);
  });

  const completed = () => ({
    status: 'completed' as const,
    artifactsCreated: 7,
    skippedProcessors: Array.from({ length: 5000 }, (_, index) => ({ processor: 'test-processor', instance: index + 1 })),
  });
  const failed = () => ({ status: 'failed' as const, errors: ['test error', '💾'.repeat(800_000)] });
  const retry = () => ({ status: 'retry' as const, errors: ['test retry', '💾'.repeat(800_000)] });
  const cases = [
    ['failed', failed, 'terminal'],
    ['retry', retry, 'retryable'],
    ['completed', completed, 'success'],
  ] as const;

  describe.each(['stream', 'bounded text'] as const)('with a %s binding', (binding) => {
    it.each(cases)('dispatch-response-cap-masks-terminal-container-outcome preserves an oversized %s outcome', async (status, makeOutcome, resultStatus) => {
      outcome = makeOutcome();
      let contentLength: string | null = null;
      const { dispatch } = createProcessingContainerDispatcher({
        baseUrl,
        trustProducer: true,
        allowUnauthenticated: true,
        maxResponseBytes: JOB_OUTCOME_RESPONSE_BYTES,
        container: {
          async fetch(url, init) {
            const response = await fetch(url, init);
            contentLength = response.headers.get('content-length');
            if (binding === 'stream') return response;
            return {
              status: response.status,
              headers: response.headers,
              cancel: async () => { if (!response.body?.locked) await response.body?.cancel(); },
              async readBoundedText(maxBytes, signal, decoder) {
                expect(maxBytes).toBe(JOB_OUTCOME_RESPONSE_BYTES);
                let bytes = 0;
                const bounded = response.body!.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
                  transform(chunk, controller) {
                    bytes += chunk.byteLength;
                    if (bytes > maxBytes) controller.error(new Error('body exceeded test binding budget'));
                    else controller.enqueue(chunk);
                  },
                }), { signal });
                return decoder.decode(await new Response(bounded).arrayBuffer());
              },
            };
          },
        },
      });

      const result = await dispatch(job, { attempts: 3 });
      expect(contentLength).not.toBeNull();
      expect(Number(contentLength)).toBeLessThanOrEqual(JOB_OUTCOME_RESPONSE_BYTES);
      expect(result).toMatchObject({ status: resultStatus, identity: { ...job, attempts: 3 }, outcome: { status, truncated: true } });
      if (status === 'completed' && result.status === 'success' && result.outcome.status === 'completed') {
        expect(result.outcome.artifactsCreated).toBe(7);
        expect(result.outcome.skippedProcessors.length).toBeGreaterThan(0);
        expect(result.outcome.skippedProcessors.length).toBeLessThan(5000);
      } else if (status === 'failed' || status === 'retry') {
        expect(result).toMatchObject({ outcome: { errors: [outcome.status === 'failed' ? 'test error' : 'test retry'] } });
      }
    });
  });
});
