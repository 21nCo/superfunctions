import { describe, expect, it, vi } from 'vitest';
import {
  createProcessingRequestBuilder,
  MAX_JOB_ATTEMPTS,
  MAX_JOB_FIELD_LENGTH,
  type ProcessingJobAuthorizationDecision,
  type ProcessingJobAuthorizationRequest,
  type ProcessingRequestBuilderOptions,
  type ProcessingRequestResult,
} from '../src/queues/dispatch-authorization.js';
import * as root from '../src/index.js';

const ORDINARY_KEY = 'processing:file_1:ver_1:thumbnail';
const HOST_KEY = 'host-run-1';
const job = { fileId: 'file_1', versionId: 'ver_1', idempotencyKey: ORDINARY_KEY };
const forcedJob = { ...job, force: true };

/** A builder whose authorizer returns `decision` as is, so a test can pass a malformed one. */
function hostDecides(
  decision: unknown | ((request: ProcessingJobAuthorizationRequest) => unknown),
  options: { tenantId?: string; maxRequestBytes?: number } = {},
) {
  const authorizeJob = vi.fn(async (request: ProcessingJobAuthorizationRequest) =>
    (typeof decision === 'function' ? decision(request) : decision) as ProcessingJobAuthorizationDecision);
  return { authorizeJob, build: createProcessingRequestBuilder({ authorizeJob, ...options }) };
}

function expectAuthorized(result: ProcessingRequestResult) {
  if (result.status !== 'authorized') throw new Error(`refused: ${result.reason}`);
  return { identity: result.identity, sent: JSON.parse(result.body) as { job: Record<string, unknown>; attempts: number } };
}

describe('run key', () => {
  it.each([
    ['forced', forcedJob, true],
    ['ordinary', job, false],
  ])('refuses an %s job when the host neither returns nor attests a key', async (_mode, envelope, force) => {
    const { build, authorizeJob } = hostDecides({ authorized: true, force });

    expect(await build(envelope)).toMatchObject({ status: 'refused', reason: 'run-key-required', retryable: false });
    expect(authorizeJob).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['forced', forcedJob, true],
    ['ordinary', job, false],
  ])('sends only the key the host returns for an %s job', async (_mode, envelope, force) => {
    const { build } = hostDecides({ authorized: true, force, idempotencyKey: HOST_KEY });

    const result = await build(envelope);

    const { identity, sent } = expectAuthorized(result);
    expect(identity.idempotencyKey).toBe(HOST_KEY);
    expect(sent.job.idempotencyKey).toBe(HOST_KEY);
    expect(JSON.stringify(result)).not.toContain(ORDINARY_KEY);
  });

  it('sends the message key when the host attests it', async () => {
    const { build } = hostDecides({ authorized: true, attestEnvelopeKey: true });

    const { identity, sent } = expectAuthorized(await build(job));

    expect(identity.idempotencyKey).toBe(ORDINARY_KEY);
    expect(sent).toEqual({ job, attempts: 1 });
  });

  it.each([
    ['missing', undefined],
    ['empty', ''],
    ['too long', 'k'.repeat(MAX_JOB_FIELD_LENGTH + 1)],
  ])('refuses an attested message key that is %s', async (_case, idempotencyKey) => {
    const { build } = hostDecides({ authorized: true, attestEnvelopeKey: true });

    expect(await build({ ...job, idempotencyKey })).toMatchObject({ status: 'refused', reason: 'run-key-required' });
  });

  it.each([
    ['returned', { idempotencyKey: HOST_KEY }, HOST_KEY],
    ['attested', { attestEnvelopeKey: true }, ORDINARY_KEY],
  ])('keeps the %s key of a forced job on attempts 1 and 2 and on concurrent deliveries', async (_case, key, expected) => {
    const { build } = hostDecides({ authorized: true, force: true, ...key });

    const results = await Promise.all([1, 2, 2].map((attempts) => build(forcedJob, { attempts })));

    const requests = results.map(expectAuthorized);
    expect(requests.map(({ sent }) => sent.attempts)).toEqual([1, 2, 2]);
    expect(requests.map(({ identity }) => identity.attempts)).toEqual([1, 2, 2]);
    for (const { identity, sent } of requests) {
      expect(identity.idempotencyKey).toBe(expected);
      expect(sent.job).toMatchObject({ idempotencyKey: expected, force: true });
    }
  });
});

describe('force mode', () => {
  it.each([
    ['says nothing about force', forcedJob, undefined],
    ['approves only an ordinary run', forcedJob, false],
    ['approves a forced run the message did not ask for', job, true],
  ])('refuses when the host %s', async (_case, envelope, force) => {
    const { build } = hostDecides({ authorized: true, force, idempotencyKey: HOST_KEY });

    expect(await build(envelope)).toMatchObject({ status: 'refused', reason: 'force-mismatch' });
  });

  it('asks about the exact file and version and sends force once the host allows it', async () => {
    const { build, authorizeJob } = hostDecides((request: ProcessingJobAuthorizationRequest) => ({
      authorized: true,
      force: request.fileId === 'file_1' && request.versionId === 'ver_1',
      idempotencyKey: HOST_KEY,
    }));

    const { identity, sent } = expectAuthorized(await build(forcedJob));

    expect(authorizeJob.mock.calls[0][0]).toMatchObject({ fileId: 'file_1', versionId: 'ver_1', force: true });
    expect(identity.force).toBe(true);
    expect(sent.job.force).toBe(true);
    expect(await build({ ...forcedJob, versionId: 'ver_2' })).toMatchObject({ reason: 'force-mismatch' });
  });

  it('treats only a literal true as a request for force', async () => {
    const { build } = hostDecides({ authorized: true, idempotencyKey: HOST_KEY });

    const { identity, sent } = expectAuthorized(await build({ ...job, force: 'true' }));

    expect(identity.force).toBe(false);
    expect(sent.job).not.toHaveProperty('force');
  });
});

describe('tenant scope', () => {
  const approval = { authorized: true, idempotencyKey: HOST_KEY };

  it.each([
    ['returns no tenant', undefined],
    ['returns another tenant', 'tenant_b'],
    ['returns a tenant that differs only in case', 'Tenant_a'],
    ['returns a tenant that differs only in whitespace', 'tenant_a '],
  ])('refuses a scoped job when the host %s, whatever the message claims', async (_case, tenantId) => {
    const { build } = hostDecides({ ...approval, tenantId }, { tenantId: 'tenant_a' });

    expect(await build({ ...job, tenantId: 'tenant_a' })).toMatchObject({ status: 'refused', reason: 'tenant-mismatch' });
  });

  it('takes the tenant from the host and passes the message tenant on only as a label', async () => {
    const { build, authorizeJob } = hostDecides({ ...approval, tenantId: 'tenant_a' }, { tenantId: 'tenant_a' });

    const { identity, sent } = expectAuthorized(await build({ ...job, tenantId: 'tenant_b' }));

    expect(identity.tenantId).toBe('tenant_a');
    expect(sent.job).not.toHaveProperty('tenantId');
    expect(authorizeJob.mock.calls[0][0].envelopeTenantId).toBe('tenant_b');
  });

  it('never reports a message tenant the host did not confirm', async () => {
    const { build } = hostDecides(approval);

    expect(expectAuthorized(await build({ ...job, tenantId: 'tenant_b' })).identity.tenantId).toBeUndefined();
  });

  it('accepts a tenant over 512 characters containing a TAB and compares it exactly', async () => {
    const tenantId = `tenant\t${'a'.repeat(600)}`;
    const scoped = (returned: string) => hostDecides({ ...approval, tenantId: returned }, { tenantId }).build(job);

    expect(expectAuthorized(await scoped(tenantId)).identity.tenantId).toBe(tenantId);
    expect(await scoped(`${tenantId}a`)).toMatchObject({ reason: 'tenant-mismatch' });
    expect(await scoped(tenantId.replaceAll('\t', ' '))).toMatchObject({ reason: 'tenant-mismatch' });
  });
});

describe('request size', () => {
  const longKeyJob = { ...job, idempotencyKey: 'k'.repeat(MAX_JOB_FIELD_LENGTH) };

  it('measures the final body, after the host key replaced a long message key', async () => {
    const { build, authorizeJob } = hostDecides({ authorized: true, idempotencyKey: HOST_KEY }, { maxRequestBytes: 200 });

    const { sent } = expectAuthorized(await build(longKeyJob));

    expect(authorizeJob).toHaveBeenCalledTimes(1);
    expect(sent.job.idempotencyKey).toBe(HOST_KEY);
  });

  it('refuses a final body over the limit', async () => {
    const { build, authorizeJob } = hostDecides({ authorized: true, attestEnvelopeKey: true }, { maxRequestBytes: 200 });

    expect(await build(longKeyJob)).toMatchObject({ status: 'refused', reason: 'request-too-large', retryable: false });
    expect(authorizeJob).toHaveBeenCalledTimes(1);
  });

  it('counts UTF-8 bytes and allows a body of exactly the limit', async () => {
    const decision = { authorized: true, idempotencyKey: 'é'.repeat(20) };
    const result = await hostDecides(decision).build(job);
    if (result.status !== 'authorized') throw new Error(result.reason);
    const bytes = Buffer.byteLength(result.body);
    expect(bytes).toBeGreaterThan(result.body.length);

    expect(await hostDecides(decision, { maxRequestBytes: bytes }).build(job)).toEqual(result);
    expect(await hostDecides(decision, { maxRequestBytes: bytes - 1 }).build(job)).toMatchObject({
      reason: 'request-too-large',
    });
  });
});

describe('message parsing', () => {
  it.each([
    ['null', null],
    ['a string', 'file_1'],
    ['an array', [job]],
    ['no fileId', { versionId: 'ver_1' }],
    ['an empty versionId', { ...job, versionId: '' }],
    ['a numeric fileId', { ...job, fileId: 1 }],
    ['a fileId over the field limit', { ...job, fileId: 'f'.repeat(MAX_JOB_FIELD_LENGTH + 1) }],
  ])('refuses %s without asking the host', async (_case, envelope) => {
    const { build, authorizeJob } = hostDecides({ authorized: true, idempotencyKey: HOST_KEY });

    expect(await build(envelope)).toMatchObject({ status: 'refused', reason: 'invalid-envelope', retryable: false });
    expect(authorizeJob).not.toHaveBeenCalled();
  });

  it('accepts producer-valid details, keeps the request id and leaves file details out of the body', async () => {
    const { build } = hostDecides({ authorized: true, idempotencyKey: HOST_KEY, tenantId: 'tenant_a' });

    const { sent } = expectAuthorized(await build({
      ...job,
      mimeType: 'm'.repeat(1024),
      size: -1,
      fileName: '',
      storageKey: 'files/file_1',
      tenantId: 'tenant_b',
      requestId: 'req\t1',
      jobId: 'job_1',
    }));

    expect(sent.job).toEqual({
      fileId: 'file_1',
      versionId: 'ver_1',
      idempotencyKey: HOST_KEY,
      requestId: 'req\t1',
      jobId: 'job_1',
    });
  });

  it.each([
    ['both rows', { file: 'fgen_test_file', version: 'fgen_test_version' }],
    ['the version only', { file: null, version: 'fgen_test_version' }],
  ])('passes on the marks of %s without showing them to the host', async (_case, generation) => {
    const { build, authorizeJob } = hostDecides({ authorized: true, idempotencyKey: HOST_KEY });

    const { identity, sent } = expectAuthorized(await build({ ...job, generation }));

    expect(sent.job.generation).toEqual(generation);
    expect(identity).not.toHaveProperty('generation');
    expect(authorizeJob.mock.calls[0][0]).not.toHaveProperty('generation');
  });

  it.each([
    ['null', null],
    ['a string', 'fgen_test_file'],
    ['without a version', { file: 'fgen_test_file' }],
    ['with an empty mark', { file: '', version: 'fgen_test_version' }],
    ['with a mark over the field limit', { file: null, version: 'v'.repeat(MAX_JOB_FIELD_LENGTH + 1) }],
  ])('refuses marks that are %s without asking the host', async (_case, generation) => {
    const { build, authorizeJob } = hostDecides({ authorized: true, idempotencyKey: HOST_KEY });

    expect(await build({ ...job, generation })).toMatchObject({ status: 'refused', reason: 'invalid-envelope', retryable: false });
    expect(authorizeJob).not.toHaveBeenCalled();
  });

  it('leaves out a job id and request id the container would ignore', async () => {
    const { build } = hostDecides({ authorized: true, idempotencyKey: HOST_KEY });

    const { sent } = expectAuthorized(await build({ ...job, jobId: 7, requestId: 'r'.repeat(MAX_JOB_FIELD_LENGTH + 1) }));

    expect(sent.job).toEqual({ ...job, idempotencyKey: HOST_KEY });
  });

  it.each([0, 1.5, Number.NaN, MAX_JOB_ATTEMPTS + 1])('refuses attempt number %s', async (attempts) => {
    const { build, authorizeJob } = hostDecides({ authorized: true, idempotencyKey: HOST_KEY });

    expect(await build(job, { attempts })).toMatchObject({ status: 'refused', reason: 'invalid-attempts' });
    expect(authorizeJob).not.toHaveBeenCalled();
  });
});

describe('host decision', () => {
  it.each([
    ['for good', undefined, false],
    ['for good, explicitly', false, false],
    ['for now', true, true],
  ])('refuses a job the host denies %s', async (_case, retryable, expected) => {
    const { build } = hostDecides({ authorized: false, retryable, idempotencyKey: HOST_KEY });

    expect(await build(job)).toMatchObject({ status: 'refused', reason: 'denied', retryable: expected });
  });

  it('gives a retryable refusal when the authorizer throws or rejects', async () => {
    const cause = new Error('test database offline');
    const throws = createProcessingRequestBuilder({ authorizeJob: () => { throw cause; } });
    const rejects = createProcessingRequestBuilder({ authorizeJob: () => Promise.reject(cause) });

    for (const build of [throws, rejects]) {
      expect(await build(job)).toMatchObject({ status: 'refused', reason: 'authorizer-failed', retryable: true, cause });
    }
  });

  it.each([
    ['undefined', undefined],
    ['a bare true', true],
    ['no authorized field', { idempotencyKey: HOST_KEY }],
    ['a truthy authorized', { authorized: 'yes', idempotencyKey: HOST_KEY }],
    ['an empty key', { authorized: true, idempotencyKey: '' }],
    ['a key the container would ignore', { authorized: true, idempotencyKey: 'k'.repeat(MAX_JOB_FIELD_LENGTH + 1) }],
    ['a null key', { authorized: true, idempotencyKey: null, attestEnvelopeKey: true }],
    ['a truthy attestation', { authorized: true, attestEnvelopeKey: 'yes' }],
    ['both a key and an attestation', { authorized: true, idempotencyKey: HOST_KEY, attestEnvelopeKey: true }],
    ['a truthy force', { authorized: true, idempotencyKey: HOST_KEY, force: 1 }],
    ['an empty tenant', { authorized: true, idempotencyKey: HOST_KEY, tenantId: '' }],
  ])('refuses a decision that is or has %s', async (_case, decision) => {
    const { build } = hostDecides(decision);

    expect(await build(job)).toMatchObject({ status: 'refused', reason: 'invalid-decision', retryable: true });
  });

  it.each([
    ['a string', 'true'],
    ['a number', 1],
    ['null', null],
  ])('keeps a denied job retryable when its retryable flag is %s', async (_case, retryable) => {
    const { build } = hostDecides({ authorized: false, retryable });

    expect(await build(job)).toMatchObject({ status: 'refused', reason: 'invalid-decision', retryable: true });
  });

  it('does not let the authorizer change the job it was asked about', async () => {
    const { build } = hostDecides((request: ProcessingJobAuthorizationRequest) => {
      expect(Object.isFrozen(request)).toBe(true);
      return { authorized: true, idempotencyKey: HOST_KEY };
    });

    expect(expectAuthorized(await build(job)).sent.job.fileId).toBe('file_1');
  });
});

describe('configuration', () => {
  const authorizeJob = () => ({ authorized: false }) as const;

  it.each([
    ['neither an authorizer nor producer trust', {}],
    ['producer trust turned off', { trustProducer: false }],
    ['a truthy producer trust', { trustProducer: 'yes' }],
    ['both an authorizer and producer trust', { authorizeJob, trustProducer: true }],
    ['an authorizer that is not a function', { authorizeJob: {} }],
    ['a tenant scope with producer trust', { trustProducer: true, tenantId: 'tenant_a' }],
    ['an empty tenant scope', { authorizeJob, tenantId: '' }],
    ['a null tenant scope', { authorizeJob, tenantId: null }],
    ['a zero size limit', { authorizeJob, maxRequestBytes: 0 }],
    ['a fractional size limit', { authorizeJob, maxRequestBytes: 10.5 }],
  ])('rejects %s', (_case, options) => {
    expect(() => createProcessingRequestBuilder(options as unknown as ProcessingRequestBuilderOptions))
      .toThrow(/^FILEFN_QUEUE_DISPATCH_CONFIG_INVALID/);
  });

  it('runs a trusted producer\'s ordinary job under its own key but refuses a forced one', async () => {
    const build = createProcessingRequestBuilder({ trustProducer: true });

    const { identity, sent } = expectAuthorized(await build({ ...job, tenantId: 'tenant_b' }));

    expect(sent).toEqual({ job, attempts: 1 });
    expect(identity.tenantId).toBeUndefined();
    expect(await build(forcedJob)).toMatchObject({ status: 'refused', reason: 'force-mismatch' });
  });

  it('is not exported from the package root yet', () => {
    expect(root).not.toHaveProperty('createProcessingRequestBuilder');
  });
});
