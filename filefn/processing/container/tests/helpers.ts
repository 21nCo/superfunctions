import { createFileFn, type FileFn, type Processor } from '@filefn/server';
import type { StorageAdapter } from '@superfunctions/storage';
import { expect } from 'vitest';
import type { RunningContainer } from '../src/main.js';
import { sharedDatabase } from './fixtures/shared-database.js';

/**
 * The producer side: a FileFn on the container's database and bucket that adds
 * jobs to `jobs`, as JSON round trips, instead of running them.
 */
export function createProducer(storage: StorageAdapter, processors: Processor[], jobs: unknown[]): FileFn {
  return createFileFn({
    database: sharedDatabase,
    storage,
    policies: [{ name: 'media', contentTypes: ['image/png', 'application/pdf'], visibility: 'shared' }],
    processing: {
      enabled: true,
      processors,
      flowFn: {
        getQueue: () => ({
          name: 'filefn.processing',
          async add(job: unknown) {
            jobs.push(JSON.parse(JSON.stringify(job)));
            return { jobId: `job_${jobs.length}` };
          },
        }),
      },
    },
  });
}

/** Stores an object through a signed upload URL. */
export async function put(storage: StorageAdapter, key: string, data: Uint8Array, contentType: string): Promise<void> {
  const upload = await storage.signUploadUrl!({ key, expiresInSeconds: 300, constraints: { contentType, contentLength: data.length } });
  const response = await fetch(upload.url, { method: 'PUT', headers: upload.headers, body: new Uint8Array(data) });
  await response.arrayBuffer();
  expect(response.status).toBe(200);
}

/** Posts one job to the container's `/jobs`. */
export async function postJob(container: RunningContainer, token: string, job: unknown, attempts = 1) {
  const response = await fetch(`http://127.0.0.1:${container.port}/jobs`, {
    method: 'POST',
    // Without keep-alive, close() does not wait for an idle connection to time out.
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, connection: 'close' },
    body: JSON.stringify({ job, attempts }),
  });
  return { status: response.status, body: (await response.json()) as { outcome: { status: string; artifactsCreated?: number } } };
}
