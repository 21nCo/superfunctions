import { describe, expect, it, vi } from 'vitest';
import {
  createProcessingRequestBuilder,
  MAX_JOB_FIELD_LENGTH,
  type ProcessingJobAuthorizationDecision,
  type ProcessingJobAuthorizationRequest,
} from '../src/queues/dispatch-authorization.js';

const job = { fileId: 'file_1', versionId: 'ver_1', idempotencyKey: 'processing:file_1:ver_1:thumbnail' };

function allowingHost() {
  const authorizeJob = vi.fn(async (_request: ProcessingJobAuthorizationRequest): Promise<ProcessingJobAuthorizationDecision> =>
    ({ authorized: true, idempotencyKey: 'host-run-1' }));
  return { authorizeJob, build: createProcessingRequestBuilder({ authorizeJob }) };
}

describe('generation marks of a queued job', () => {
  it.each([
    ['both rows', { file: 'fgen_test_file', version: 'fgen_test_version' }],
    ['the version only', { file: null, version: 'fgen_test_version' }],
  ])('passes on the marks of %s without showing them to the host', async (_case, generation) => {
    const { build, authorizeJob } = allowingHost();

    const result = await build({ ...job, generation });

    if (result.status !== 'authorized') throw new Error(`refused: ${result.reason}`);
    expect(JSON.parse(result.body).job.generation).toEqual(generation);
    expect(result.identity).not.toHaveProperty('generation');
    expect(authorizeJob.mock.calls[0][0]).not.toHaveProperty('generation');
  });

  it.each([
    ['null', null],
    ['a string', 'fgen_test_file'],
    ['without a version', { file: 'fgen_test_file' }],
    ['with an empty mark', { file: '', version: 'fgen_test_version' }],
    ['with a mark over the field limit', { file: null, version: 'v'.repeat(MAX_JOB_FIELD_LENGTH + 1) }],
  ])('refuses marks that are %s without asking the host', async (_case, generation) => {
    const { build, authorizeJob } = allowingHost();

    expect(await build({ ...job, generation })).toMatchObject({ status: 'refused', reason: 'invalid-envelope', retryable: false });
    expect(authorizeJob).not.toHaveBeenCalled();
  });
});
