import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFileFnClient, generateFileId } from '../index.js';
import { createHttpClient, createReplayHttpClientFactory, FileFnHttpError, isWellFormedId, UPLOAD_RESULT_INVALID_ERROR } from '../client.js';
import {
  REPLAY_OUTCOME_UNCONFIRMED_ERROR,
  REPLAY_SCOPE_MISMATCH_ERROR,
  REPLAY_SCOPE_UNCONFIRMED_ERROR,
  UPLOAD_SESSION_ENDED_ERROR,
  UploadManager,
  isConfirmedSessionEnd,
  prepareUploadInput,
  replayScopeOf,
} from '../upload-manager.js';
import { OPFSStore } from '../offline/opfs-store.js';
import { OfflineSync } from '../offline/sync.js';

const mockFetch = vi.fn();

beforeEach(() => {
  vi.stubGlobal('fetch', mockFetch);
  mockFetch.mockReset();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function jsonResponse(data: unknown, status = 200, headers: Record<string, string> = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? 'OK' : 'Error',
    headers: new Headers(headers),
    json: () => Promise.resolve(data),
    text: () => Promise.resolve(JSON.stringify(data)),
  };
}

function blob(size: number): Blob {
  return new Blob([new Uint8Array(size).fill(1)], { type: 'application/octet-stream' });
}

const FILE_ID = 'file_00000000000000000000000000000001';
const SCOPE = 'rs_test-replay-scope';
const KEY = 'test-idempotency-key-1';

function requestUrls(): string[] {
  return mockFetch.mock.calls.map((call) => String(call[0]));
}

function requestHeaders(index: number): Headers {
  return new Headers((mockFetch.mock.calls[index][1] as RequestInit).headers);
}

function manager(): UploadManager {
  return new UploadManager(createHttpClient({ baseUrl: 'https://api.test/files' }));
}

const replayInput = { policy: 'p', file: blob(10), fileId: FILE_ID, idempotencyKey: KEY };
const unkeyedInput = { policy: 'p', file: blob(10), fileId: FILE_ID };

describe('replay wire contract: the same key and scope on every request', () => {
  it('sends the key and scope as headers (not in the body) on the init and on its follow-up replay', async () => {
    mockFetch
      // The init finds an in-progress session ...
      .mockResolvedValueOnce(jsonResponse({ ok: true, data: { uploadSessionId: 'ups_1', status: 'in_progress', totalParts: 1, chunkSizeBytes: 100, replayScope: SCOPE } }))
      // ... that completed meanwhile ...
      .mockResolvedValueOnce(jsonResponse({ ok: true, data: { status: 'completed', recordedParts: [1], totalParts: 1, chunkSizeBytes: 100, fileSize: 10 } }))
      // ... so the same key's replay reports the recorded version.
      .mockResolvedValueOnce(jsonResponse({ ok: true, data: { uploadSessionId: 'ups_1', status: 'completed', fileId: FILE_ID, versionId: 'ver_1', versionConfirmed: true, replayScope: SCOPE } }));

    const result = await manager().startUpload(replayInput, undefined, { scope: SCOPE });

    expect(result).toEqual({ fileId: FILE_ID, versionId: 'ver_1' });
    expect(requestUrls()).toEqual([
      'https://api.test/files/upload/init',
      'https://api.test/files/upload/ups_1/status',
      'https://api.test/files/upload/init',
    ]);
    for (const index of [0, 2]) {
      expect(requestHeaders(index).get('x-idempotency-key')).toBe(KEY);
      expect(requestHeaders(index).get('x-filefn-replay-scope')).toBe(SCOPE);
      const body = JSON.parse(String((mockFetch.mock.calls[index][1] as RequestInit).body));
      expect(body).not.toHaveProperty('idempotencyKey');
      expect(body).not.toHaveProperty('replayScope');
      expect(body.fileId).toBe(FILE_ID);
    }
  });

  it.each([
    ['names another scope', { replayScope: 'rs_test-other-scope' }, REPLAY_SCOPE_MISMATCH_ERROR],
    ['names no scope (a server before 0.8)', {}, REPLAY_SCOPE_UNCONFIRMED_ERROR],
  ])('sends nothing more when the init response %s', async (_label, scope, code) => {
    mockFetch.mockResolvedValueOnce(jsonResponse({ ok: true, data: { uploadSessionId: 'ups_1', totalParts: 1, chunkSizeBytes: 100, ...scope } }));

    const error = await manager().startUpload(replayInput, undefined, { scope: SCOPE }).catch((e: unknown) => e);

    expect((error as { code?: string }).code).toBe(code);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('keeps the online upload unmarked: no scope header without a replay', async () => {
    mockFetch
      .mockResolvedValueOnce(jsonResponse({ ok: true, data: { uploadSessionId: 'ups_1', totalParts: 1, chunkSizeBytes: 100 } }))
      .mockResolvedValueOnce(jsonResponse({ ok: true, data: { uploadSessionId: 'ups_1', status: 'pending', recordedParts: [] } }))
      .mockResolvedValueOnce(jsonResponse({ url: 'https://storage.test/part1' }))
      .mockResolvedValueOnce(jsonResponse({}, 200, { ETag: '"etag-1"' }))
      .mockResolvedValueOnce(jsonResponse({ recorded: true }))
      .mockResolvedValueOnce(jsonResponse({ fileId: FILE_ID, versionId: 'ver_1' }));

    await manager().startUpload(replayInput);

    expect(requestHeaders(0).get('x-idempotency-key')).toBe(KEY);
    expect(requestHeaders(0).has('x-filefn-replay-scope')).toBe(false);
  });
});

describe('confirmed ended-session recovery', () => {
  it.each(['aborted', 'expired'] as const)('confirms an %s init replay as the end of the key, sending nothing more', async (status) => {
    mockFetch.mockResolvedValueOnce(jsonResponse({ ok: true, data: { uploadSessionId: 'ups_1', status, totalParts: 1, chunkSizeBytes: 100, replayScope: SCOPE } }));

    const error = await manager().startUpload(replayInput, undefined, { scope: SCOPE }).catch((e: unknown) => e);

    expect((error as { code?: string }).code).toBe(UPLOAD_SESSION_ENDED_ERROR);
    expect((error as { details?: Record<string, unknown> }).details).toEqual({ uploadSessionId: 'ups_1', status });
    expect(isConfirmedSessionEnd(error)).toBe(true);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('does not confirm an end from a server refusal that only names the code', async () => {
    mockFetch.mockResolvedValueOnce(
      jsonResponse({ ok: false, error: { code: UPLOAD_SESSION_ENDED_ERROR, message: 'ended' } }, 409),
    );

    const error = await manager().startUpload(replayInput, undefined, { scope: SCOPE }).catch((e: unknown) => e);

    expect(isConfirmedSessionEnd(error)).toBe(false);
  });

  it('does not confirm an end from a status read: only an init replay retires the key', async () => {
    mockFetch
      .mockResolvedValueOnce(jsonResponse({ ok: true, data: { uploadSessionId: 'ups_1', status: 'in_progress', totalParts: 1, chunkSizeBytes: 100, replayScope: SCOPE } }))
      .mockResolvedValueOnce(jsonResponse({ ok: true, data: { status: 'expired', recordedParts: [], totalParts: 1, chunkSizeBytes: 100, fileSize: 10 } }));

    const error = await manager().startUpload(replayInput, undefined, { scope: SCOPE }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(Error);
    expect(isConfirmedSessionEnd(error)).toBe(false);
    expect((error as { code?: string }).code).not.toBe(UPLOAD_SESSION_ENDED_ERROR);
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });
});

describe('completionStarted: no part is signed or sent, the completion call finishes it', () => {
  it('finishes an init replay whose completion started without signing a part', async () => {
    mockFetch
      .mockResolvedValueOnce(jsonResponse({ ok: true, data: { uploadSessionId: 'ups_1', status: 'in_progress', completionStarted: true, totalParts: 1, chunkSizeBytes: 100 } }))
      .mockResolvedValueOnce(jsonResponse({ ok: true, data: { fileId: FILE_ID, versionId: 'ver_1' } }));

    const result = await manager().startUpload(replayInput);

    expect(result).toEqual({ fileId: FILE_ID, versionId: 'ver_1' });
    expect(requestUrls()).toEqual(['https://api.test/files/upload/init', 'https://api.test/files/upload/ups_1/complete']);
  });

  it('finishes an in-progress replay whose status reports a started completion without signing a part', async () => {
    mockFetch
      .mockResolvedValueOnce(jsonResponse({ ok: true, data: { uploadSessionId: 'ups_1', status: 'in_progress', totalParts: 2, chunkSizeBytes: 5 } }))
      .mockResolvedValueOnce(jsonResponse({ ok: true, data: { status: 'in_progress', completionStarted: true, recordedParts: [], totalParts: 2, chunkSizeBytes: 5, fileSize: 10 } }))
      .mockResolvedValueOnce(jsonResponse({ ok: true, data: { fileId: FILE_ID, versionId: 'ver_1' } }));

    const result = await manager().startUpload(replayInput);

    expect(result).toEqual({ fileId: FILE_ID, versionId: 'ver_1' });
    expect(requestUrls()).toEqual([
      'https://api.test/files/upload/init',
      'https://api.test/files/upload/ups_1/status',
      'https://api.test/files/upload/ups_1/complete',
    ]);
  });

  // client-resume-ignores-completion-started
  it('resumeUpload of a session whose completion started signs no part and calls completion', async () => {
    const client = createFileFnClient({ baseUrl: 'https://api.test/files' });
    mockFetch
      .mockResolvedValueOnce(jsonResponse({ ok: true, data: { status: 'in_progress', completionStarted: true, recordedParts: [], totalParts: 2, chunkSizeBytes: 5, fileSize: 10, fileId: FILE_ID } }))
      .mockResolvedValueOnce(jsonResponse({ ok: true, data: { fileId: FILE_ID, versionId: 'ver_1' } }));

    const result = await client.resumeUpload('ups_1', blob(10), { uploadSessionToken: 'test-upload-session-token' }).done();

    expect(result).toEqual({ fileId: FILE_ID, versionId: 'ver_1' });
    expect(requestUrls()).toEqual(['https://api.test/files/upload/ups_1/status', 'https://api.test/files/upload/ups_1/complete']);
    expect(requestHeaders(1).get('x-upload-session-token')).toBe('test-upload-session-token');
  });

  it('resumeUpload still sends the missing parts when the completion has not started', async () => {
    const client = createFileFnClient({ baseUrl: 'https://api.test/files' });
    mockFetch
      .mockResolvedValueOnce(jsonResponse({ ok: true, data: { status: 'in_progress', completionStarted: false, recordedParts: [1], totalParts: 2, chunkSizeBytes: 5, fileSize: 10 } }))
      .mockResolvedValueOnce(jsonResponse({ url: 'https://storage.test/part2' }))
      .mockResolvedValueOnce(jsonResponse({}, 200, { ETag: '"etag-2"' }))
      .mockResolvedValueOnce(jsonResponse({ recorded: true }))
      .mockResolvedValueOnce(jsonResponse({ ok: true, data: { fileId: FILE_ID, versionId: 'ver_1' } }));

    await client.resumeUpload('ups_1', blob(10)).done();

    expect(requestUrls()).toEqual([
      'https://api.test/files/upload/ups_1/status',
      'https://api.test/files/upload/ups_1/parts/2/sign',
      'https://storage.test/part2',
      'https://api.test/files/upload/ups_1/parts/2/complete',
      'https://api.test/files/upload/ups_1/complete',
    ]);
  });
});

describe('client-replay-response-validation-lax: a contradictory answer moves nothing', () => {
  it.each([
    ['a status with completionStarted that is not in progress', { status: 'pending', completionStarted: true, recordedParts: [], totalParts: 2, chunkSizeBytes: 5, fileSize: 10 }],
    ['a status with a part list that is not a list of counts', { status: 'in_progress', recordedParts: ['1'], totalParts: 2, chunkSizeBytes: 5, fileSize: 10 }],
  ])('refuses %s and sends no part and no completion', async (_label, status) => {
    mockFetch
      .mockResolvedValueOnce(jsonResponse({ ok: true, data: { uploadSessionId: 'ups_1', status: 'in_progress', totalParts: 2, chunkSizeBytes: 5 } }))
      .mockResolvedValueOnce(jsonResponse({ ok: true, data: status }));

    const error = await manager().startUpload(replayInput).catch((e: unknown) => e);

    expect((error as { code?: string }).code).toBe(UPLOAD_RESULT_INVALID_ERROR);
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['a zero part count', { totalParts: 0, chunkSizeBytes: 100 }],
    ['a layout whose last part starts past the file', { totalParts: 3, chunkSizeBytes: 5 }],
  ])('refuses an init with %s for a non-empty file before signing any part', async (_label, layout) => {
    mockFetch.mockResolvedValueOnce(jsonResponse({ ok: true, data: { uploadSessionId: 'ups_1', ...layout } }));

    const error = await manager().startUpload(unkeyedInput).catch((e: unknown) => e);

    expect((error as { code?: string }).code).toBe(UPLOAD_RESULT_INVALID_ERROR);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('still uploads an empty file under a zero part count', async () => {
    mockFetch
      .mockResolvedValueOnce(jsonResponse({ ok: true, data: { uploadSessionId: 'ups_1', totalParts: 0, chunkSizeBytes: 100 } }))
      .mockResolvedValueOnce(jsonResponse({ ok: true, data: { fileId: FILE_ID, versionId: 'ver_1' } }));

    const result = await manager().startUpload({ ...unkeyedInput, file: blob(0) });

    expect(result).toEqual({ fileId: FILE_ID, versionId: 'ver_1' });
    expect(requestUrls()).toEqual(['https://api.test/files/upload/init', 'https://api.test/files/upload/ups_1/complete']);
  });

  it('keeps the successful empty-body FileFn proxy-part answer (its ETag header) for this release', async () => {
    const http = createHttpClient({ baseUrl: 'https://api.test/files' });
    mockFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: new Headers({ ETag: '"etag-1"' }),
      json: () => Promise.reject(new Error('no body')),
      text: () => Promise.resolve(''),
    });

    const part = await http.uploadPartToSignedUrl('/upload/ups_1/parts/1', {}, blob(10), 'test-upload-session-token', undefined, {
      uploadSessionId: 'ups_1',
      partNumber: 1,
    });

    expect(part).toEqual({ etag: '"etag-1"' });
    expect((mockFetch.mock.calls[0][1] as RequestInit).redirect).toBe('error');
  });
});

describe('session-id-caret-roundtrip-runtime-dependent: one ID rule on every runtime', () => {
  const accepted = ['ups_1', 'sess:2026.a', 'sess%41x', 'v|1[2]', "a!$&'()*+,;=@~-_"];
  const refused = ['v|1^[2]', 'a^b', '.', '..', '%2e', '.%2E', 'sess/1', 'sess\\1', 'sess?1', 'sess#1', 'a"b', 'a<b>', 'a`b', 'a{b}', 'sess 1', 'sessé1', 'a\u007fb', ''];

  it.each(accepted)('accepts %s', (id) => {
    expect(isWellFormedId(id)).toBe(true);
  });

  it.each(refused)('refuses %j', (id) => {
    expect(isWellFormedId(id)).toBe(false);
  });

  it('refuses a session ID with "^" from the init before any other request', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse({ ok: true, data: { uploadSessionId: 'v|1^[2]', totalParts: 1, chunkSizeBytes: 100 } }));

    const error = await manager().startUpload(replayInput).catch((e: unknown) => e);

    expect((error as { code?: string }).code).toBe(UPLOAD_RESULT_INVALID_ERROR);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });
});

describe('replayed session end', () => {
  it.each([
    ['a numeric session ID', 42],
    ['a session ID that is a dot segment', '..'],
  ])('keeps an expired answer with %s ambiguous instead of confirming the end', async (_label, uploadSessionId) => {
    const client = createFileFnClient({ baseUrl: 'https://api.test/files' });
    mockFetch.mockResolvedValueOnce(jsonResponse({ ok: true, data: { uploadSessionId, status: 'expired', totalParts: 1, chunkSizeBytes: 100 } }));
    const error = await client.uploadFile({ policy: 'p', file: blob(10), fileId: generateFileId(), idempotencyKey: KEY }).done().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect((error as { code?: string }).code).not.toBe(UPLOAD_SESSION_ENDED_ERROR);
    expect(isConfirmedSessionEnd(error)).toBe(false);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['a success envelope with an error member (null)', { ok: true, error: null, data: { uploadSessionId: 'ups_1', status: 'expired', totalParts: 1, chunkSizeBytes: 100 } }],
    ['a payload with an error member (null)', { ok: true, data: { uploadSessionId: 'ups_1', status: 'expired', error: null, totalParts: 1, chunkSizeBytes: 100 } }],
  ])('keeps the key on %s: no confirmed end and no second request', async (_label, body) => {
    const client = createFileFnClient({ baseUrl: 'https://api.test/files' });
    mockFetch.mockReset();
    mockFetch.mockResolvedValueOnce(jsonResponse(body));
    const error = await client.uploadFile({ policy: 'p', file: blob(10), fileId: generateFileId(), idempotencyKey: KEY }).done().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect((error as { code?: string }).code).not.toBe(UPLOAD_SESSION_ENDED_ERROR);
    expect(isConfirmedSessionEnd(error)).toBe(false);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('refuses an init that would send parts without a usable chunk size, and sends no part', async () => {
    const client = createFileFnClient({ baseUrl: 'https://api.test/files' });
    mockFetch.mockReset();
    mockFetch.mockResolvedValueOnce(jsonResponse({ ok: true, data: { uploadSessionId: 'ups_1', totalParts: 2, chunkSizeBytes: 0 } }));
    const error = await client.uploadFile({ policy: 'p', file: blob(10), fileId: generateFileId() }).done().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('confirms the end of a well-formed expired session of a keyed init', async () => {
    const client = createFileFnClient({ baseUrl: 'https://api.test/files' });
    mockFetch.mockResolvedValueOnce(jsonResponse({ ok: true, data: { uploadSessionId: 'ups_1', status: 'expired', totalParts: 1, chunkSizeBytes: 100 } }));
    const error = await client.uploadFile({ policy: 'p', file: blob(10), fileId: generateFileId(), idempotencyKey: KEY }).done().catch((e: unknown) => e);
    expect((error as { code?: string }).code).toBe(UPLOAD_SESSION_ENDED_ERROR);
  });
});

describe('the online upload accepts what the server sends', () => {
  it.each([
    ['a legacy { data } envelope without ok', 'session_003', (data: Record<string, unknown>) => ({ data })],
    ['a server-generated session ID with ":" and "."', 'sess:2026.a', (data: Record<string, unknown>) => ({ ok: true, data })],
    // Every URL parser leaves these unchanged in a path, so they reach the router as they are.
    ['a server-generated session ID with a literal "%"', 'sess%41x', (data: Record<string, unknown>) => ({ ok: true, data })],
    ['a server-generated session ID with "|[]"', 'v|1[2]', (data: Record<string, unknown>) => ({ ok: true, data })],
  ])('completes an upload whose init answers with %s', async (_label, uploadSessionId, wrap) => {
    const client = createFileFnClient({ baseUrl: 'https://api.test/files' });
    mockFetch
      .mockResolvedValueOnce(jsonResponse(wrap({ uploadSessionId, chunkSizeBytes: 100, totalParts: 1 })))
      .mockResolvedValueOnce(jsonResponse({ url: 'https://storage.test/upload/part1' }))
      .mockResolvedValueOnce(jsonResponse({}, 200, { ETag: '"etag-1"' }))
      .mockResolvedValueOnce(jsonResponse({ recorded: true }))
      .mockResolvedValueOnce(jsonResponse({ fileId: 'file_00000003', versionId: 'ver.2026:1' }));
    const result = await client.uploadFile({ policy: 'p', file: blob(10), fileId: 'file_00000003' }).done();
    expect(result).toEqual({ fileId: 'file_00000003', versionId: 'ver.2026:1' });
    // The server router matches the raw segment and never decodes it.
    expect(mockFetch.mock.calls[1][0]).toBe(`https://api.test/files/upload/${uploadSessionId}/parts/1/sign`);
    expect(mockFetch.mock.calls[4][0]).toBe(`https://api.test/files/upload/${uploadSessionId}/complete`);
  });

  it.each([
    ['a path separator', 'sess/1'],
    ['an escaped dot segment', '%2e'],
    ['an escaped double-dot segment', '.%2E'],
    ['a backslash', 'sess\\1'],
    ['a query delimiter', 'sess?1'],
    ['whitespace', 'sess 1'],
    ['a non-ASCII character', 'sess\u00e91'],
    // Newer WHATWG URL parsers (Node 24) percent-encode "^" in a path, older ones keep it.
    ['a "^", which only some URL parsers keep', 'v|1^[2]'],
  ])('refuses a session ID with %s, which cannot reach the server as one raw segment', async (_label, uploadSessionId) => {
    const client = createFileFnClient({ baseUrl: 'https://api.test/files' });
    mockFetch.mockResolvedValueOnce(jsonResponse({ ok: true, data: { uploadSessionId, chunkSizeBytes: 100, totalParts: 1 } }));
    const error = await client.uploadFile({ policy: 'p', file: blob(10), fileId: generateFileId() }).done().catch((e: unknown) => e);
    expect((error as { code?: string }).code).toBe('FILEFN_UPLOAD_RESULT_INVALID');
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });
});

describe('getFileVersion', () => {
  it.each([
    ['a well-formed version ID raw', 'ver.2026:1', 'ver.2026:1'],
    ['a malformed version ID as one encoded segment', 'ver/../x', 'ver%2F..%2Fx'],
  ])('sends %s', async (_label, versionId, segment) => {
    const http = createHttpClient({ baseUrl: 'https://api.test/files' });
    mockFetch.mockResolvedValueOnce(jsonResponse({ ok: true, data: { fileId: FILE_ID, versionId } }));

    await http.getFileVersion(FILE_ID, versionId).catch(() => undefined);

    expect(requestUrls()).toEqual([`https://api.test/files/${FILE_ID}/versions/${segment}`]);
  });

  // client-version-dot-segment-normalization: a URL parser collapses each of these.
  it.each(['.', '..', '%2e', '%2E%2E', '.%2e'])('refuses the dot-segment version ID %s in getFileVersion and uploadArtifact: nothing sent', async (versionId) => {
    const http = createHttpClient({ baseUrl: 'https://api.test/files' });
    mockFetch.mockResolvedValue(jsonResponse({ ok: true, data: { fileId: FILE_ID, versionId } }));

    const read = await http.getFileVersion(FILE_ID, versionId).catch((e: unknown) => e);
    const put = await http
      .uploadArtifact({ fileId: FILE_ID, versionId, kind: 'thumbnail-small', data: blob(1), mimeType: 'image/webp' })
      .catch((e: unknown) => e);

    expect((read as { code?: string }).code).toBe('FILEFN_INVALID_VERSION_ID');
    expect((put as { code?: string }).code).toBe('FILEFN_INVALID_VERSION_ID');
    expect(mockFetch).not.toHaveBeenCalled();
  });
});

describe('idempotency-key-header-unvalidated: an explicit key reaches the wire exactly or not at all', () => {
  it.each([
    ['an empty key', ''],
    ['a key with surrounding spaces', ' k '],
    ['a key with a trailing newline', 'k\n'],
    ['a non-ASCII key', 'schl\u00fcssel-\u043a\u043b\u044e\u0447'],
    ['a key over 255 characters', 'k'.repeat(256)],
  ])('refuses %s before any request', async (_label, idempotencyKey) => {
    const client = createFileFnClient({ baseUrl: 'https://api.test/files' });

    const error = await client.uploadFile({ ...unkeyedInput, idempotencyKey }).done().catch((e: unknown) => e);

    expect((error as { code?: string }).code).toBe('FILEFN_INVALID_IDEMPOTENCY_KEY');
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('refuses it in prepareUploadInput, which both uploadFile paths run before staging or sending', async () => {
    await expect(prepareUploadInput({ ...unkeyedInput, idempotencyKey: 'k\n' })).rejects.toMatchObject({ code: 'FILEFN_INVALID_IDEMPOTENCY_KEY' });
    await expect(prepareUploadInput(replayInput)).resolves.toMatchObject({ idempotencyKey: KEY });
  });

  it('refuses it before any preprocessor runs', async () => {
    const matches = vi.fn().mockResolvedValue(true);
    const error = await manager()
      .startUpload({ ...unkeyedInput, idempotencyKey: ' k ', preprocessors: [{ name: 'p', matches, process: vi.fn() }] })
      .catch((e: unknown) => e);

    expect((error as { code?: string }).code).toBe('FILEFN_INVALID_IDEMPOTENCY_KEY');
    expect(matches).not.toHaveBeenCalled();
    expect(mockFetch).not.toHaveBeenCalled();
  });
});

describe('client-replay-response-validation-lax: a status read that does not describe the session moves nothing', () => {
  it('refuses a status naming another session with out-of-range parts: no part signed, no completion', async () => {
    mockFetch
      .mockResolvedValueOnce(jsonResponse({ ok: true, data: { uploadSessionId: 'ups_1', status: 'in_progress', totalParts: 2, chunkSizeBytes: 5 } }))
      .mockResolvedValueOnce(jsonResponse({ ok: true, data: { uploadSessionId: 'ups_2', status: 'in_progress', totalParts: 1, chunkSizeBytes: 5, fileSize: 10, recordedParts: [1, 2] } }));

    const error = await manager().startUpload(replayInput).catch((e: unknown) => e);

    expect((error as { code?: string }).code).toBe(UPLOAD_RESULT_INVALID_ERROR);
    expect(requestUrls()).toEqual(['https://api.test/files/upload/init', 'https://api.test/files/upload/ups_1/status']);
  });

  it.each([
    ['recorded parts past the layout', { totalParts: 2, chunkSizeBytes: 5, fileSize: 10, recordedParts: [1, 3] }],
    ['a part number zero', { totalParts: 2, chunkSizeBytes: 5, fileSize: 10, recordedParts: [0] }],
    ['another layout', { totalParts: 1, chunkSizeBytes: 5, fileSize: 10, recordedParts: [] }],
  ])('refuses an init-replay status with %s', async (_label, status) => {
    mockFetch
      .mockResolvedValueOnce(jsonResponse({ ok: true, data: { uploadSessionId: 'ups_1', status: 'in_progress', totalParts: 2, chunkSizeBytes: 5 } }))
      .mockResolvedValueOnce(jsonResponse({ ok: true, data: { status: 'in_progress', ...status } }));

    const error = await manager().startUpload(replayInput).catch((e: unknown) => e);

    expect((error as { code?: string }).code).toBe(UPLOAD_RESULT_INVALID_ERROR);
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['a part only one alias lists', { recordedParts: [1, 2], uploadedParts: [1] }],
    ['an invalid second alias', { recordedParts: [1], uploadedParts: [1, 3] }],
    ['a part the second alias repeats', { recordedParts: [1, 2], uploadedParts: [1, 1] }],
  ])('refuses an init-replay status with %s: no part signed, no completion', async (_label, parts) => {
    mockFetch
      .mockResolvedValueOnce(jsonResponse({ ok: true, data: { uploadSessionId: 'ups_1', status: 'in_progress', totalParts: 2, chunkSizeBytes: 5 } }))
      .mockResolvedValueOnce(jsonResponse({ ok: true, data: { status: 'in_progress', totalParts: 2, chunkSizeBytes: 5, fileSize: 10, ...parts } }));

    const error = await manager().startUpload(replayInput).catch((e: unknown) => e);

    expect((error as { code?: string }).code).toBe(UPLOAD_RESULT_INVALID_ERROR);
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it('accepts an init-replay status with one alias and sends only the missing part', async () => {
    mockFetch
      .mockResolvedValueOnce(jsonResponse({ ok: true, data: { uploadSessionId: 'ups_1', status: 'in_progress', totalParts: 2, chunkSizeBytes: 5 } }))
      .mockResolvedValueOnce(jsonResponse({ ok: true, data: { status: 'in_progress', totalParts: 2, chunkSizeBytes: 5, fileSize: 10, uploadedParts: [1] } }))
      .mockResolvedValueOnce(jsonResponse({ url: 'https://storage.test/part2' }))
      .mockResolvedValueOnce(jsonResponse({}, 200, { ETag: '"etag-2"' }))
      .mockResolvedValueOnce(jsonResponse({ recorded: true }))
      .mockResolvedValueOnce(jsonResponse({ fileId: FILE_ID, versionId: 'ver_1' }));

    await expect(manager().startUpload(replayInput)).resolves.toEqual({ fileId: FILE_ID, versionId: 'ver_1' });
    expect(requestUrls()).toContain('https://api.test/files/upload/ups_1/parts/2/sign');
    expect(requestUrls()).not.toContain('https://api.test/files/upload/ups_1/parts/1/sign');
  });

  it('accepts an init-replay status whose aliases list the same parts in another order', async () => {
    mockFetch
      .mockResolvedValueOnce(jsonResponse({ ok: true, data: { uploadSessionId: 'ups_1', status: 'in_progress', totalParts: 2, chunkSizeBytes: 5 } }))
      .mockResolvedValueOnce(jsonResponse({ ok: true, data: { status: 'in_progress', totalParts: 2, chunkSizeBytes: 5, fileSize: 10, recordedParts: [2, 1], uploadedParts: [1, 2] } }))
      .mockResolvedValueOnce(jsonResponse({ fileId: FILE_ID, versionId: 'ver_1' }));

    await expect(manager().startUpload(replayInput)).resolves.toEqual({ fileId: FILE_ID, versionId: 'ver_1' });
    expect(requestUrls()).toEqual(['https://api.test/files/upload/init', 'https://api.test/files/upload/ups_1/status', 'https://api.test/files/upload/ups_1/complete']);
  });

  it.each([
    ['part aliases that disagree', { status: 'in_progress', totalParts: 2, chunkSizeBytes: 5, fileSize: 10, recordedParts: [1], uploadedParts: [2] }],
    ['no layout at all', { status: 'in_progress', recordedParts: [] }],
    ['another session', { uploadSessionId: 'ups_2', status: 'in_progress', totalParts: 1, chunkSizeBytes: 100, fileSize: 10, recordedParts: [] }],
    ['a part past its layout', { status: 'in_progress', totalParts: 1, chunkSizeBytes: 100, fileSize: 10, recordedParts: [2] }],
  ])('resumeUpload refuses a status with %s: no part signed, no completion', async (_label, status) => {
    mockFetch.mockResolvedValueOnce(jsonResponse({ ok: true, data: status }));

    const error = await manager().resumeUpload('ups_1', blob(10)).catch((e: unknown) => e);

    expect((error as { code?: string }).code).toBe(UPLOAD_RESULT_INVALID_ERROR);
    expect(requestUrls()).toEqual(['https://api.test/files/upload/ups_1/status']);
  });
});

describe('client-replay-response-validation-lax: a status read naming another file moves nothing', () => {
  const otherFileStatus = { uploadSessionId: 'ups_1', fileId: 'file_00000000000000000000000000000002', status: 'in_progress', completionStarted: true, totalParts: 2, chunkSizeBytes: 5, fileSize: 10, recordedParts: [] };

  it('startUpload refuses it: no part signed, no completion', async () => {
    mockFetch
      .mockResolvedValueOnce(jsonResponse({ ok: true, data: { uploadSessionId: 'ups_1', status: 'in_progress', totalParts: 2, chunkSizeBytes: 5 } }))
      .mockResolvedValueOnce(jsonResponse({ ok: true, data: otherFileStatus }));

    const error = await manager().startUpload(replayInput).catch((e: unknown) => e);

    expect((error as { code?: string }).code).toBe(UPLOAD_RESULT_INVALID_ERROR);
    expect(requestUrls()).toEqual(['https://api.test/files/upload/init', 'https://api.test/files/upload/ups_1/status']);
  });

  it('resumeUpload refuses it when the caller names the file: no completion', async () => {
    const client = createFileFnClient({ baseUrl: 'https://api.test/files' });
    mockFetch.mockResolvedValueOnce(jsonResponse({ ok: true, data: otherFileStatus }));

    const error = await client.resumeUpload('ups_1', blob(10), { fileId: FILE_ID }).done().catch((e: unknown) => e);

    expect((error as { code?: string }).code).toBe(UPLOAD_RESULT_INVALID_ERROR);
    expect(requestUrls()).toEqual(['https://api.test/files/upload/ups_1/status']);
  });

  it('reports exact progress from the session layout when the status omits it', async () => {
    mockFetch
      .mockResolvedValueOnce(jsonResponse({ ok: true, data: { uploadSessionId: 'ups_1', chunkSizeBytes: 5, totalParts: 2 } }))
      .mockResolvedValueOnce(jsonResponse({ ok: true, data: { status: 'in_progress', recordedParts: [1] } }))
      .mockResolvedValueOnce(jsonResponse({ url: 'https://storage.test/part2' }))
      .mockResolvedValueOnce(jsonResponse({}, 200, { ETag: '"etag-2"' }))
      .mockResolvedValueOnce(jsonResponse({ recorded: true }))
      .mockResolvedValueOnce(jsonResponse({ fileId: FILE_ID, versionId: 'ver_1' }));
    const m = manager();
    const handle = m.createHandle(replayInput, (h) => m.startUpload(replayInput, h));
    const bytes: number[] = [];
    handle.onProgress((progress) => bytes.push(progress.bytesUploaded));

    await handle.done();

    expect(bytes).toEqual([10]);
    expect(requestUrls()).toContain('https://api.test/files/upload/ups_1/parts/2/sign');
  });
});

describe('client-keyed-replay-legacy-statusless-init: a keyed init without a status (servers before 0.8)', () => {
  // The pre-0.8 (0.7.3) replay of an existing session: no status, no token.
  const legacyReplay = { uploadSessionId: 'ups_1', uploadMode: 'multipart', chunkSizeBytes: 5, totalParts: 2, expiresAt: '2030-01-01T00:00:00.000Z', warnings: [] };

  // legacy-keyed-completed-replay-unconfirmed: a session-binding server's completion names the completed session
  // (stock 0.7.3 /complete returns only {fileId, versionId}, refused below).
  it('finishes a session that reads completed when a session-binding server\'s completion names this session, and reads the recorded version back: no part signed, no second init', async () => {
    mockFetch
      .mockResolvedValueOnce(jsonResponse({ ok: true, data: legacyReplay }))
      .mockResolvedValueOnce(jsonResponse({ ok: true, data: { uploadSessionId: 'ups_1', fileId: FILE_ID, status: 'completed', totalParts: 2, chunkSizeBytes: 5, fileSize: 10, recordedParts: [1, 2], uploadedParts: [1, 2] } }))
      .mockResolvedValueOnce(jsonResponse({ ok: true, data: { uploadSessionId: 'ups_1', fileId: FILE_ID, versionId: 'ver_1' } }))
      .mockResolvedValueOnce(jsonResponse({ ok: true, data: { fileId: FILE_ID, versionId: 'ver_1' } }));

    await expect(manager().startUpload(replayInput)).resolves.toEqual({ fileId: FILE_ID, versionId: 'ver_1' });
    expect(requestUrls()).toEqual(['https://api.test/files/upload/init', 'https://api.test/files/upload/ups_1/status', 'https://api.test/files/upload/ups_1/complete', 'https://api.test/files/' + FILE_ID + '/versions/ver_1']);
  });

  // 0.7.3 completes an old row with the file's current version: nothing binds that version to this session.
  it.each([
    ['a version', { fileId: FILE_ID, versionId: 'ver_2' }],
    ['a confirmed version', { fileId: FILE_ID, versionId: 'ver_2', versionConfirmed: true }],
  ])('refuses a completion that names %s but not this session with a typed outcome: no part signed, no second init, no settlement', async (_label, completion) => {
    mockFetch
      .mockResolvedValueOnce(jsonResponse({ ok: true, data: legacyReplay }))
      .mockResolvedValueOnce(jsonResponse({ ok: true, data: { uploadSessionId: 'ups_1', fileId: FILE_ID, status: 'completed', totalParts: 2, chunkSizeBytes: 5, fileSize: 10, recordedParts: [1, 2] } }))
      .mockResolvedValueOnce(jsonResponse({ ok: true, data: completion }))
      .mockResolvedValueOnce(jsonResponse({ ok: true, data: { fileId: FILE_ID, versionId: 'ver_2' } }));

    const error = await manager().startUpload(replayInput).catch((e: unknown) => e);

    expect((error as { code?: string }).code).toBe(REPLAY_OUTCOME_UNCONFIRMED_ERROR);
    expect((error as { details?: Record<string, unknown> }).details).toEqual({ uploadSessionId: 'ups_1', status: 'completed' });
    expect(isConfirmedSessionEnd(error)).toBe(false);
    expect(requestUrls()).toEqual(['https://api.test/files/upload/init', 'https://api.test/files/upload/ups_1/status', 'https://api.test/files/upload/ups_1/complete']);
  });

  // client-replay-response-validation-lax: the two part aliases must describe one set.
  it.each(['pending', 'completed'])('refuses a %s status whose part aliases disagree before any sign or completion', async (status) => {
    mockFetch
      .mockResolvedValueOnce(jsonResponse({ ok: true, data: legacyReplay }))
      .mockResolvedValueOnce(jsonResponse({ ok: true, data: { uploadSessionId: 'ups_1', fileId: FILE_ID, status, totalParts: 2, chunkSizeBytes: 5, fileSize: 10, recordedParts: [1, 2], uploadedParts: [] } }));

    const error = await manager().startUpload(replayInput).catch((e: unknown) => e);

    expect((error as { code?: string }).code).toBe(UPLOAD_RESULT_INVALID_ERROR);
    expect(requestUrls()).toEqual(['https://api.test/files/upload/init', 'https://api.test/files/upload/ups_1/status']);
  });

  it('accepts two part aliases that list the same 10,000 parts in different orders', async () => {
    const recordedParts = Array.from({ length: 10_000 }, (_, i) => i + 1);
    const uploadedParts = [...recordedParts].reverse();
    mockFetch
      .mockResolvedValueOnce(jsonResponse({ ok: true, data: { ...legacyReplay, chunkSizeBytes: 1, totalParts: 10_000 } }))
      .mockResolvedValueOnce(jsonResponse({ ok: true, data: { uploadSessionId: 'ups_1', fileId: FILE_ID, status: 'completed', totalParts: 10_000, recordedParts, uploadedParts } }))
      .mockResolvedValueOnce(jsonResponse({ ok: true, data: { uploadSessionId: 'ups_1', fileId: FILE_ID, versionId: 'ver_1' } }))
      .mockResolvedValueOnce(jsonResponse({ ok: true, data: { fileId: FILE_ID, versionId: 'ver_1' } }));

    await expect(manager().startUpload(replayInput)).resolves.toEqual({ fileId: FILE_ID, versionId: 'ver_1' });
    expect(requestUrls()).toHaveLength(4);
  });

  // 0.7.3 completeSession returns the stored IDs unchecked, or the file's current version for an old row.
  it.each([
    ['no longer exists', () => jsonResponse({ ok: false, error: { code: 'FILEFN_FILE_NOT_FOUND', message: 'File not found' } }, 404)],
    ['reads back as another version', () => jsonResponse({ ok: true, data: { fileId: FILE_ID, versionId: 'ver_2' } })],
  ])('refuses a completed session whose recorded version %s with FILEFN_UPLOAD_RECONCILE_FAILED', async (_label, readBack) => {
    mockFetch
      .mockResolvedValueOnce(jsonResponse({ ok: true, data: legacyReplay }))
      .mockResolvedValueOnce(jsonResponse({ ok: true, data: { uploadSessionId: 'ups_1', fileId: FILE_ID, status: 'completed', totalParts: 2, chunkSizeBytes: 5, fileSize: 10, recordedParts: [1, 2] } }))
      .mockResolvedValueOnce(jsonResponse({ ok: true, data: { uploadSessionId: 'ups_1', fileId: FILE_ID, versionId: 'ver_1' } }))
      .mockResolvedValueOnce(readBack());

    const error = await manager().startUpload(replayInput).catch((e: unknown) => e);

    expect((error as { code?: string }).code).toBe('FILEFN_UPLOAD_RECONCILE_FAILED');
    expect(requestUrls()).toHaveLength(4);
  });

  it.each([
    ['another file', { uploadSessionId: 'ups_1', fileId: 'file_00000000000000000000000000000002', versionId: 'ver_1' }],
    ['another session', { uploadSessionId: 'ups_2', fileId: FILE_ID, versionId: 'ver_1' }],
    ['no version (the 0.7.3 409 for an old row whose file is gone)', { ok: false, error: { code: 'FILEFN_UPLOAD_ALREADY_COMPLETED', message: 'Upload session already completed' } }, 409],
  ])('refuses the recorded result of a completed session that names %s with a typed outcome and no further request', async (_label, completion, status = 200) => {
    mockFetch
      .mockResolvedValueOnce(jsonResponse({ ok: true, data: legacyReplay }))
      .mockResolvedValueOnce(jsonResponse({ ok: true, data: { uploadSessionId: 'ups_1', fileId: FILE_ID, status: 'completed', totalParts: 2, chunkSizeBytes: 5, fileSize: 10, recordedParts: [1, 2] } }))
      .mockResolvedValueOnce(jsonResponse('ok' in completion ? completion : { ok: true, data: completion }, status));

    const error = await manager().startUpload(replayInput).catch((e: unknown) => e);

    expect((error as { code?: string }).code).toBe(REPLAY_OUTCOME_UNCONFIRMED_ERROR);
    expect(isConfirmedSessionEnd(error)).toBe(false);
    expect(requestUrls()).toHaveLength(3);
  });

  it.each(['aborted', 'expired'])('refuses a session that reads %s with a typed outcome: no part signed, no completion', async (status) => {
    mockFetch
      .mockResolvedValueOnce(jsonResponse({ ok: true, data: legacyReplay }))
      .mockResolvedValueOnce(jsonResponse({ ok: true, data: { uploadSessionId: 'ups_1', fileId: FILE_ID, status, totalParts: 2, chunkSizeBytes: 5, fileSize: 10, recordedParts: [1, 2], uploadedParts: [1, 2] } }));

    const error = await manager().startUpload(replayInput).catch((e: unknown) => e);

    expect((error as { code?: string }).code).toBe(REPLAY_OUTCOME_UNCONFIRMED_ERROR);
    expect((error as { details?: Record<string, unknown> }).details).toEqual({ uploadSessionId: 'ups_1', status });
    expect(isConfirmedSessionEnd(error)).toBe(false);
    expect(requestUrls()).toEqual(['https://api.test/files/upload/init', 'https://api.test/files/upload/ups_1/status']);
  });

  it('sends only the parts an in-progress replayed session is missing', async () => {
    mockFetch
      .mockResolvedValueOnce(jsonResponse({ ok: true, data: legacyReplay }))
      .mockResolvedValueOnce(jsonResponse({ ok: true, data: { uploadSessionId: 'ups_1', status: 'in_progress', totalParts: 2, chunkSizeBytes: 5, fileSize: 10, recordedParts: [1] } }))
      .mockResolvedValueOnce(jsonResponse({ url: 'https://storage.test/part2' }))
      .mockResolvedValueOnce(jsonResponse({}, 200, { ETag: '"etag-2"' }))
      .mockResolvedValueOnce(jsonResponse({ recorded: true }))
      .mockResolvedValueOnce(jsonResponse({ fileId: FILE_ID, versionId: 'ver_1' }));

    const result = await manager().startUpload(replayInput);

    expect(result).toEqual({ fileId: FILE_ID, versionId: 'ver_1' });
    expect(requestUrls()).toEqual([
      'https://api.test/files/upload/init',
      'https://api.test/files/upload/ups_1/status',
      'https://api.test/files/upload/ups_1/parts/2/sign',
      'https://storage.test/part2',
      'https://api.test/files/upload/ups_1/parts/2/complete',
      'https://api.test/files/upload/ups_1/complete',
    ]);
  });

  it('reads no status for an init without a key', async () => {
    mockFetch
      .mockResolvedValueOnce(jsonResponse({ ok: true, data: { ...legacyReplay, totalParts: 1, chunkSizeBytes: 100 } }))
      .mockResolvedValueOnce(jsonResponse({ url: 'https://storage.test/part1' }))
      .mockResolvedValueOnce(jsonResponse({}, 200, { ETag: '"etag-1"' }))
      .mockResolvedValueOnce(jsonResponse({ recorded: true }))
      .mockResolvedValueOnce(jsonResponse({ fileId: FILE_ID, versionId: 'ver_1' }));

    await manager().startUpload(unkeyedInput);

    expect(requestUrls()).not.toContain('https://api.test/files/upload/ups_1/status');
  });
});

describe('replay-transport hooks', () => {
  it('beforeSend runs before every request, retries included, and a rejection sends nothing', async () => {
    const beforeSend = vi.fn().mockResolvedValue(undefined);
    const http = createHttpClient({ baseUrl: 'https://api.test/files', retryOptions: { maxRetries: 1, baseDelayMs: 0, maxDelayMs: 0 } }, { beforeSend });
    mockFetch
      .mockResolvedValueOnce(jsonResponse({ ok: false, error: { code: 'FILEFN_UNAVAILABLE' } }, 503))
      .mockResolvedValueOnce(jsonResponse({ ok: true, data: { status: 'pending', recordedParts: [] } }));

    await http.getUploadStatus('ups_1');
    expect(beforeSend).toHaveBeenCalledTimes(2);

    mockFetch.mockClear();
    beforeSend.mockRejectedValueOnce(new Error('principal switched'));
    await expect(http.getUploadStatus('ups_1')).rejects.toThrow('principal switched');
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('authHeaders replaces config.getAuthHeaders', async () => {
    const getAuthHeaders = vi.fn().mockResolvedValue({ authorization: 'Bearer test-config-token' });
    const http = createHttpClient(
      { baseUrl: 'https://api.test/files', getAuthHeaders },
      { authHeaders: async () => ({ authorization: 'Bearer test-partition-token' }) },
    );
    mockFetch.mockResolvedValueOnce(jsonResponse({ ok: true, data: { status: 'pending', recordedParts: [] } }));

    await http.getUploadStatus('ups_1');

    expect(requestHeaders(0).get('authorization')).toBe('Bearer test-partition-token');
    expect(getAuthHeaders).not.toHaveBeenCalled();
  });

  it('replayScopeOf refuses an anonymous or empty principal and gives a stable rs_ hex scope', async () => {
    for (const principalId of ['', 'anonymous']) {
      await expect(replayScopeOf({ principalId })).rejects.toMatchObject({ code: REPLAY_SCOPE_UNCONFIRMED_ERROR });
    }
    const scope = await replayScopeOf({ principalId: 'user-test-1', tenantId: 'tenant-test-1' });
    expect(scope).toMatch(/^rs_[0-9a-f]{64}$/);
    expect(await replayScopeOf({ principalId: 'user-test-1', tenantId: 'tenant-test-1' })).toBe(scope);
    expect(await replayScopeOf({ principalId: 'user-test-1' })).not.toBe(scope);
  });
});

describe('bound offline replay transport', () => {
  it.each([
    { runtime: 'document', baseUrl: 'https://absolute.test/files/', service: 'https://absolute.test/files' },
    { runtime: 'document', baseUrl: '../files', service: 'https://original.test/files' },
    { runtime: 'worker', baseUrl: 'files', service: 'https://original.test/app/files' },
  ])('pins $baseUrl in a $runtime across replay attempts', async ({ runtime, baseUrl, service }) => {
    const setBase = (href: string) => {
      if (runtime === 'document') vi.stubGlobal('document', { baseURI: href });
      else vi.stubGlobal('location', { href });
    };
    setBase('https://original.test/app/index.html');
    const order: string[] = [];
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockImplementationOnce(async () => {
        order.push('send');
        setBase('https://after-retry.test/');
        return new Response(null, { status: 503 });
      })
      .mockImplementationOnce(async () => {
        order.push('send');
        return Response.json({ status: 'pending', recordedParts: [] });
      });
    const replay = createReplayHttpClientFactory({
      baseUrl, fetch, retryOptions: { maxRetries: 1, baseDelayMs: 0, maxDelayMs: 0 },
    });
    setBase('https://before-replay.test/');
    await replay({
      authHeaders: async () => {
        order.push('auth');
        return { Authorization: 'Bearer test-replay-token' };
      },
      beforeSend: async () => { order.push('guard'); },
    }).getUploadStatus('ups_1');

    expect(order).toEqual(['auth', 'guard', 'send', 'auth', 'guard', 'send']);
    for (const [url, init] of fetch.mock.calls) {
      expect(url).toBe(`${service}/upload/ups_1/status`);
      expect(init).toMatchObject({ redirect: 'error', headers: { Authorization: 'Bearer test-replay-token' } });
    }
  });

  it('refuses unresolved relative replay while the ordinary transport accepts a relative base', async () => {
    vi.stubGlobal('document', undefined);
    vi.stubGlobal('location', undefined);
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json({ status: 'pending', recordedParts: [] }));
    const config = { baseUrl: '/files', fetch };
    const replay = createReplayHttpClientFactory(config);
    vi.stubGlobal('location', { href: 'https://later.test/' });

    expect(() => replay({})).toThrow('Offline replay requires a resolvable HTTP(S) service base URL');
    expect(fetch).not.toHaveBeenCalled();
    await createHttpClient(config).getUploadStatus('ups_1');
    const [[url, init]] = fetch.mock.calls;
    expect(url).toBe('/files/upload/ups_1/status');
    expect(init).not.toHaveProperty('redirect');
  });

  it('honors transport configuration supplied by prototype getters', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json({ status: 'pending', recordedParts: [] }));
    class Config {
      readonly baseUrl = 'https://api.test/files';
      get credentials() { return 'omit' as const; }
      get fetch() { return fetch; }
    }

    await createReplayHttpClientFactory(new Config())({}).getUploadStatus('ups_1');

    expect(fetch).toHaveBeenCalledWith('https://api.test/files/upload/ups_1/status', expect.objectContaining({
      credentials: 'omit', redirect: 'error',
    }));
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('pins proxy part PUTs and leaves presigned storage PUTs on their existing credential path', async () => {
    vi.stubGlobal('document', { baseURI: 'https://original.test/app/index.html' });
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => new Response(null, { headers: { ETag: '"test-etag"' } }));
    const replay = createReplayHttpClientFactory({ baseUrl: './files', fetch, credentials: 'include' });
    const http = replay({ authHeaders: async () => ({ Authorization: 'Bearer test-replay-token' }) });
    vi.stubGlobal('document', { baseURI: 'https://later.test/' });
    await http.uploadPartToSignedUrl('/upload/ups_1/parts/1', {}, blob(1), 'test-session-token');
    await http.uploadPartToSignedUrl('https://storage.test/part', { 'x-test-signed': 'test-value' }, blob(1));
    expect(fetch.mock.calls).toEqual([
      ['https://original.test/app/files/upload/ups_1/parts/1', expect.objectContaining({
        redirect: 'error', credentials: 'include',
        headers: { Authorization: 'Bearer test-replay-token', 'x-upload-session-token': 'test-session-token' },
      })],
      ['https://storage.test/part', expect.objectContaining({
        credentials: 'omit', headers: { 'x-test-signed': 'test-value' },
      })],
    ]);
    expect(fetch.mock.calls[1][1]).not.toHaveProperty('redirect');
  });
});

describe('client-replay-response-validation-lax: an init or completion naming another file moves nothing', () => {
  const OTHER_FILE_ID = 'file_00000000000000000000000000000002';

  it('startUpload refuses an in-progress init whose completion started for another file: no sign, no completion', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse({ ok: true, data: { uploadSessionId: 'ups_1', status: 'in_progress', completionStarted: true, fileId: OTHER_FILE_ID, totalParts: 1, chunkSizeBytes: 100 } }));

    const error = await manager().startUpload(replayInput).catch((e: unknown) => e);

    expect((error as { code?: string }).code).toBe(UPLOAD_RESULT_INVALID_ERROR);
    expect(requestUrls()).toEqual(['https://api.test/files/upload/init']);
  });

  it.each([
    ['whose completion started, for the file the caller names', { completionStarted: true, recordedParts: [] }, { fileId: FILE_ID }],
    ['with every part recorded, for the file its status names', { recordedParts: [1, 2], fileId: FILE_ID }, {}],
  ])('resumeUpload refuses a completion naming another file, session %s, and keeps the handle file', async (_label, status, options) => {
    const client = createFileFnClient({ baseUrl: 'https://api.test/files' });
    mockFetch
      .mockResolvedValueOnce(jsonResponse({ ok: true, data: { status: 'in_progress', totalParts: 2, chunkSizeBytes: 5, fileSize: 10, ...status } }))
      .mockResolvedValueOnce(jsonResponse({ ok: true, data: { fileId: OTHER_FILE_ID, versionId: 'ver_1' } }));
    const handle = client.resumeUpload('ups_1', blob(10), options);

    const error = await handle.done().catch((e: unknown) => e);

    expect((error as { code?: string }).code).toBe('FILEFN_CLIENT_FILE_ID_MISMATCH');
    expect(handle.fileId).toBe(FILE_ID);
    expect(requestUrls()).toEqual(['https://api.test/files/upload/ups_1/status', 'https://api.test/files/upload/ups_1/complete']);
  });
});

describe('replay-progress-partial-status-layout: a status repeating a part moves nothing', () => {
  it('refuses recordedParts [1, 1] after a keyed init: no part signed, no completion, no progress past the file', async () => {
    mockFetch
      .mockResolvedValueOnce(jsonResponse({ ok: true, data: { uploadSessionId: 'ups_1', chunkSizeBytes: 5, totalParts: 2 } }))
      .mockResolvedValueOnce(jsonResponse({ ok: true, data: { status: 'in_progress', recordedParts: [1, 1] } }));
    const m = manager();
    const handle = m.createHandle(replayInput, (h) => m.startUpload(replayInput, h));
    const bytes: number[] = [];
    handle.onProgress((progress) => bytes.push(progress.bytesUploaded));

    const error = await handle.done().catch((e: unknown) => e);

    expect((error as { code?: string }).code).toBe(UPLOAD_RESULT_INVALID_ERROR);
    expect(bytes).toEqual([]);
    expect(requestUrls()).toEqual(['https://api.test/files/upload/init', 'https://api.test/files/upload/ups_1/status']);
  });
});

describe('session-id-caret-roundtrip-runtime-dependent: resumeUpload sends nothing for a malformed session ID', () => {
  it.each(['session^test', 'ups/1', '..'])('refuses %j from the public client and the manager before any request', async (id) => {
    const client = createFileFnClient({ baseUrl: 'https://api.test/files' });

    const fromClient = await client.resumeUpload(id, blob(10)).done().catch((e: unknown) => e);
    const fromManager = await manager().resumeUpload(id, blob(10)).catch((e: unknown) => e);

    expect((fromClient as { code?: string }).code).toBe('FILEFN_INVALID_UPLOAD_SESSION_ID');
    expect((fromManager as { code?: string }).code).toBe('FILEFN_INVALID_UPLOAD_SESSION_ID');
    expect(mockFetch).not.toHaveBeenCalled();
  });
});

describe('client-replay-response-validation-lax: a status read with a malformed identity is never adopted', () => {
  it.each([
    ['a numeric fileId', { fileId: 42 }],
    ['a fileId outside the server grammar', { fileId: 'not-a-file-id' }],
  ])('resumeUpload without a caller fileId refuses %s: no sign, part or completion, handle file unset', async (_label, identity) => {
    const client = createFileFnClient({ baseUrl: 'https://api.test/files' });
    mockFetch.mockResolvedValue(jsonResponse({ ok: true, data: { status: 'in_progress', totalParts: 2, chunkSizeBytes: 5, fileSize: 10, recordedParts: [], ...identity } }));
    const handle = client.resumeUpload('ups_1', blob(10));

    const error = await handle.done().catch((e: unknown) => e);

    expect((error as { code?: string }).code).toBe(UPLOAD_RESULT_INVALID_ERROR);
    expect(handle.fileId).toBeUndefined();
    expect(requestUrls().every((url) => url === 'https://api.test/files/upload/ups_1/status')).toBe(true);
  });
});

describe('client-replay-response-validation-lax: a response that does not identify this upload', () => {
  it.each([
    ['completed', { fileId: FILE_ID, versionId: 'ver_1' }],
    ['aborted', {}],
    ['expired', {}],
    ['in_progress', { completionStarted: true }],
    ['in_progress', {}],
  ])('refuses an unkeyed init that reports a %s session %j: nothing adopted, signed or completed', async (status, extra) => {
    mockFetch.mockResolvedValueOnce(jsonResponse({ ok: true, data: { uploadSessionId: 'ups_1', status, totalParts: 1, chunkSizeBytes: 100, ...extra } }));

    const error = await manager().startUpload(unkeyedInput).catch((e: unknown) => e);

    expect((error as { code?: string }).code).toBe(UPLOAD_RESULT_INVALID_ERROR);
    expect(isConfirmedSessionEnd(error)).toBe(false);
    expect(requestUrls()).toEqual(['https://api.test/files/upload/init']);
  });

  it('leaves the handle without the refused session or its token', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse({ ok: true, data: { uploadSessionId: 'ups_1', uploadSessionToken: 'upls_test-token', status: 'in_progress', completionStarted: true, totalParts: 1, chunkSizeBytes: 100 } }));
    const handle = createFileFnClient({ baseUrl: 'https://api.test/files' }).uploadFile(unkeyedInput);

    await expect(handle.done()).rejects.toMatchObject({ code: UPLOAD_RESULT_INVALID_ERROR });
    expect(handle.uploadSessionId).toBeFalsy();
    expect((handle as { uploadSessionToken?: string }).uploadSessionToken).toBeUndefined();
    expect(handle.fileId).toBe(FILE_ID);
    expect(requestUrls()).toEqual(['https://api.test/files/upload/init']);
  });

  const singlePartUpload = () =>
    mockFetch
      .mockResolvedValueOnce(jsonResponse({ ok: true, data: { uploadSessionId: 'ups_1', totalParts: 1, chunkSizeBytes: 100 } }))
      .mockResolvedValueOnce(jsonResponse({ url: 'https://storage.test/part1' }))
      .mockResolvedValueOnce(jsonResponse({}, 200, { ETag: '"etag-1"' }))
      .mockResolvedValueOnce(jsonResponse({ recorded: true }));

  it('refuses a completion that echoes another session on uploadFile', async () => {
    singlePartUpload().mockResolvedValueOnce(jsonResponse({ fileId: FILE_ID, versionId: 'ver_1', uploadSessionId: 'ups_other' }));

    const error = await manager().startUpload(unkeyedInput).catch((e: unknown) => e);

    expect((error as { code?: string }).code).toBe(UPLOAD_RESULT_INVALID_ERROR);
  });

  it('accepts a completion that echoes the same session', async () => {
    singlePartUpload().mockResolvedValueOnce(jsonResponse({ fileId: FILE_ID, versionId: 'ver_1', uploadSessionId: 'ups_1' }));

    await expect(manager().startUpload(unkeyedInput)).resolves.toMatchObject({ fileId: FILE_ID, versionId: 'ver_1' });
  });

  it('refuses a completion that echoes another session on resumeUpload and adopts nothing', async () => {
    mockFetch
      .mockResolvedValueOnce(jsonResponse({ ok: true, data: { uploadSessionId: 'ups_1', fileId: FILE_ID, status: 'in_progress', completionStarted: true, totalParts: 1, chunkSizeBytes: 100, fileSize: 10, recordedParts: [1] } }))
      .mockResolvedValueOnce(jsonResponse({ fileId: FILE_ID, versionId: 'ver_1', uploadSessionId: 'ups_other' }));
    const client = createFileFnClient({ baseUrl: 'https://api.test/files' });

    const error = await client.resumeUpload('ups_1', blob(10), { fileId: FILE_ID }).done().catch((e: unknown) => e);

    expect((error as { code?: string }).code).toBe(UPLOAD_RESULT_INVALID_ERROR);
    expect(requestUrls()).toEqual(['https://api.test/files/upload/ups_1/status', 'https://api.test/files/upload/ups_1/complete']);
  });
});

describe('client-legacy-expiry-wire-contract: a timed-out session on server 0.7.3', () => {
  const legacyReplay = { uploadSessionId: 'ups_1', uploadMode: 'multipart', chunkSizeBytes: 5, totalParts: 2, expiresAt: '2020-01-01T00:00:00.000Z', warnings: [] };
  // 0.7.3 getSessionStatus reports the stored status with a past expiresAt, then refuses with 410.
  const expiredRefusal = () => jsonResponse({ ok: false, error: { code: 'FILEFN_UPLOAD_EXPIRED', message: 'Upload session expired' } }, 410);

  it.each([
    ['a part sign', { status: 'pending', recordedParts: [] }, 'https://api.test/files/upload/ups_1/parts/1/sign'],
    ['the completion', { status: 'in_progress', completionStarted: true, recordedParts: [1, 2] }, 'https://api.test/files/upload/ups_1/complete'],
  ])('maps a keyed replay refused as expired at %s to an unconfirmed outcome', async (_label, status, refusedUrl) => {
    mockFetch
      .mockResolvedValueOnce(jsonResponse({ ok: true, data: legacyReplay }))
      .mockResolvedValueOnce(jsonResponse({ ok: true, data: { uploadSessionId: 'ups_1', fileId: FILE_ID, totalParts: 2, chunkSizeBytes: 5, fileSize: 10, expiresAt: '2020-01-01T00:00:00.000Z', ...status } }))
      .mockResolvedValueOnce(expiredRefusal());

    const error = await manager().startUpload(replayInput).catch((e: unknown) => e);

    expect((error as { code?: string }).code).toBe(REPLAY_OUTCOME_UNCONFIRMED_ERROR);
    expect((error as { details?: Record<string, unknown> }).details).toEqual({ uploadSessionId: 'ups_1', status: 'expired' });
    expect(isConfirmedSessionEnd(error)).toBe(false);
    expect(requestUrls().at(-1)).toBe(refusedUrl);
  });

  it('relabels only the decoded 410 refusal: the same code on another status stays as it is', async () => {
    mockFetch
      .mockResolvedValueOnce(jsonResponse({ ok: true, data: legacyReplay }))
      .mockResolvedValueOnce(jsonResponse({ ok: true, data: { uploadSessionId: 'ups_1', fileId: FILE_ID, status: 'pending', totalParts: 2, chunkSizeBytes: 5, fileSize: 10, recordedParts: [] } }))
      .mockResolvedValueOnce(jsonResponse({ ok: false, error: { code: 'FILEFN_UPLOAD_EXPIRED', message: 'expired' } }, 400));

    const error = await manager().startUpload(replayInput).catch((e: unknown) => e);

    expect((error as { code?: string }).code).toBe('FILEFN_UPLOAD_EXPIRED');
  });

  it('keeps the refusal as it is for an unkeyed upload', async () => {
    mockFetch
      .mockResolvedValueOnce(jsonResponse({ ok: true, data: { ...legacyReplay, totalParts: 1, chunkSizeBytes: 100 } }))
      .mockResolvedValueOnce(expiredRefusal());

    const error = await manager().startUpload(unkeyedInput).catch((e: unknown) => e);

    expect((error as { code?: string }).code).toBe('FILEFN_UPLOAD_EXPIRED');
  });
});

describe('legacy-staged-idempotency-key-revalidated: a key 0.4.0 staged that the header cannot carry', () => {
  // An in-memory OPFS root holding one record staged by 0.4.0.
  function memoryRoot(idempotencyKey: unknown) {
    const files = new Map<string, string | ArrayBuffer>([
      ['metadata.json', JSON.stringify({ uploadSessionId: 'offline_1', fileId: FILE_ID, policy: 'p', idempotencyKey, fileName: 'a.bin', size: 10, mimeType: 'application/octet-stream', createdAt: '2026-01-01T00:00:00.000Z', retryCount: 0, metadataVersion: 2 })],
      ['data.bin', new Uint8Array(10).fill(1).buffer],
    ]);
    const file = (name: string) => ({
      createWritable: async () => ({ write: async (data: string | ArrayBuffer) => void files.set(name, data), close: async () => {} }),
      getFile: async () => {
        const content = files.get(name);
        if (content === undefined) throw new DOMException(`${name} not found`, 'NotFoundError');
        return {
          text: async () => (typeof content === 'string' ? content : new TextDecoder().decode(content)),
          arrayBuffer: async () => (typeof content === 'string' ? new TextEncoder().encode(content).buffer : content),
        };
      },
    });
    const uploadDir = { getFileHandle: async (name: string) => file(name) };
    const recordsDir = {
      getDirectoryHandle: async () => uploadDir,
      removeEntry: async () => void files.clear(),
      async *values() {
        if (files.size > 0) yield { name: 'offline_1', kind: 'directory' };
      },
    };
    return { root: { getDirectoryHandle: async () => recordsDir }, files };
  }

  it.each([' k ', 'schl\u00fcssel'])('the built-in replay of %j sends no key, as 0.4.0 did (the server ignored its body key)', async (key) => {
    const { root, files } = memoryRoot(key);
    vi.stubGlobal('navigator', { onLine: true, storage: { getDirectory: async () => root } });
    mockFetch
      .mockResolvedValueOnce(jsonResponse({ ok: true, data: { uploadSessionId: 'ups_1', totalParts: 1, chunkSizeBytes: 100 } }))
      .mockResolvedValueOnce(jsonResponse({ url: 'https://storage.test/part1' }))
      .mockResolvedValueOnce(jsonResponse({}, 200, { ETag: '"etag-1"' }))
      .mockResolvedValueOnce(jsonResponse({ recorded: true }))
      .mockResolvedValueOnce(jsonResponse({ fileId: FILE_ID, versionId: 'ver_1' }));
    const client = createFileFnClient({ baseUrl: 'https://api.test/files', offline: { enabled: true } });

    await client.getPendingLocalDescriptor(FILE_ID);

    await vi.waitFor(() => expect(files.size).toBe(0));
    expect(requestUrls()[0]).toBe('https://api.test/files/upload/init');
    expect(requestHeaders(0).has('x-idempotency-key')).toBe(false);
  });

  it('refuses a stored key that is not a string before any request and keeps the record', async () => {
    const { root, files } = memoryRoot({ key: 'not-a-string' });
    vi.stubGlobal('navigator', { onLine: true, storage: { getDirectory: async () => root } });
    const client = createFileFnClient({ baseUrl: 'https://api.test/files', offline: { enabled: true } });

    await client.getPendingLocalDescriptor(FILE_ID);

    await vi.waitFor(() => expect(JSON.parse(files.get('metadata.json') as string).retryCount).toBe(1));
    expect(files.has('data.bin')).toBe(true);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('keeps the stored key exactly for the store and a custom UploadClient', async () => {
    const { root } = memoryRoot(' k ');
    vi.stubGlobal('navigator', { onLine: true, storage: { getDirectory: async () => root } });
    const store = new OPFSStore();
    const uploadFile = vi.fn().mockResolvedValue({ fileId: FILE_ID, versionId: 'ver_1' });

    expect((await store.getPendingUpload('offline_1'))?.idempotencyKey).toBe(' k ');
    await new OfflineSync({ store, client: { uploadFile } }).syncOne('offline_1');
    expect(uploadFile.mock.calls[0][0].idempotencyKey).toBe(' k ');
  });

  // legacy-keyed-completed-replay-unconfirmed: a statusless keyed replay on a session-binding server
  // (its completion names the session; stock 0.7.3 /complete does not, and is refused below).
  it('settles a keyed record whose statusless replay reads completed when a session-binding server\'s completion names the session, with its read-back recorded result, uploading nothing again', async () => {
    const { root, files } = memoryRoot(KEY);
    vi.stubGlobal('navigator', { onLine: true, storage: { getDirectory: async () => root } });
    mockFetch
      .mockResolvedValueOnce(jsonResponse({ ok: true, data: { uploadSessionId: 'ups_1', uploadMode: 'multipart', chunkSizeBytes: 100, totalParts: 1, expiresAt: '2030-01-01T00:00:00.000Z', warnings: [] } }))
      .mockResolvedValueOnce(jsonResponse({ ok: true, data: { uploadSessionId: 'ups_1', fileId: FILE_ID, status: 'completed', totalParts: 1, chunkSizeBytes: 100, fileSize: 10, recordedParts: [1] } }))
      .mockResolvedValueOnce(jsonResponse({ ok: true, data: { uploadSessionId: 'ups_1', fileId: FILE_ID, versionId: 'ver_1' } }))
      .mockResolvedValueOnce(jsonResponse({ ok: true, data: { fileId: FILE_ID, versionId: 'ver_1' } }));
    const client = createFileFnClient({ baseUrl: 'https://api.test/files', offline: { enabled: true } });

    await client.getPendingLocalDescriptor(FILE_ID);

    await vi.waitFor(() => expect(files.size).toBe(0));
    expect(requestUrls()).toEqual(['https://api.test/files/upload/init', 'https://api.test/files/upload/ups_1/status', 'https://api.test/files/upload/ups_1/complete', 'https://api.test/files/' + FILE_ID + '/versions/ver_1']);
    expect(requestHeaders(0).get('x-idempotency-key')).toBe(KEY);
  });

  it('keeps the record, its key and its bytes when a 0.7.3 completed replay does not bind its version to the session', async () => {
    const { root, files } = memoryRoot(KEY);
    vi.stubGlobal('navigator', { onLine: true, storage: { getDirectory: async () => root } });
    mockFetch
      .mockResolvedValueOnce(jsonResponse({ ok: true, data: { uploadSessionId: 'ups_1', uploadMode: 'multipart', chunkSizeBytes: 100, totalParts: 1, expiresAt: '2030-01-01T00:00:00.000Z', warnings: [] } }))
      .mockResolvedValueOnce(jsonResponse({ ok: true, data: { uploadSessionId: 'ups_1', fileId: FILE_ID, status: 'completed', totalParts: 1, chunkSizeBytes: 100, fileSize: 10, recordedParts: [1] } }))
      .mockResolvedValueOnce(jsonResponse({ ok: true, data: { fileId: FILE_ID, versionId: 'ver_2' } }))
      .mockResolvedValueOnce(jsonResponse({ ok: true, data: { fileId: FILE_ID, versionId: 'ver_2' } }));
    const client = createFileFnClient({ baseUrl: 'https://api.test/files', offline: { enabled: true } });

    await client.getPendingLocalDescriptor(FILE_ID);

    await vi.waitFor(() => expect(JSON.parse(files.get('metadata.json') as string).retryCount).toBe(1));
    expect(JSON.parse(files.get('metadata.json') as string).idempotencyKey).toBe(KEY);
    expect(files.has('data.bin')).toBe(true);
    expect(requestUrls()).toEqual(['https://api.test/files/upload/init', 'https://api.test/files/upload/ups_1/status', 'https://api.test/files/upload/ups_1/complete']);
  });

  it('keeps a keyed record whose 0.7.3 completed replay names a version that no longer exists', async () => {
    const { root, files } = memoryRoot(KEY);
    vi.stubGlobal('navigator', { onLine: true, storage: { getDirectory: async () => root } });
    mockFetch
      .mockResolvedValueOnce(jsonResponse({ ok: true, data: { uploadSessionId: 'ups_1', uploadMode: 'multipart', chunkSizeBytes: 100, totalParts: 1, expiresAt: '2030-01-01T00:00:00.000Z', warnings: [] } }))
      .mockResolvedValueOnce(jsonResponse({ ok: true, data: { uploadSessionId: 'ups_1', fileId: FILE_ID, status: 'completed', totalParts: 1, chunkSizeBytes: 100, fileSize: 10, recordedParts: [1] } }))
      .mockResolvedValueOnce(jsonResponse({ ok: true, data: { uploadSessionId: 'ups_1', fileId: FILE_ID, versionId: 'ver_1' } }))
      .mockResolvedValueOnce(jsonResponse({ ok: false, error: { code: 'FILEFN_FILE_NOT_FOUND', message: 'File not found' } }, 404));
    const client = createFileFnClient({ baseUrl: 'https://api.test/files', offline: { enabled: true } });

    await client.getPendingLocalDescriptor(FILE_ID);

    await vi.waitFor(() => expect(JSON.parse(files.get('metadata.json') as string).retryCount).toBe(1));
    expect(files.has('data.bin')).toBe(true);
    expect(requestUrls()).toHaveLength(4);
  });
});

describe('client-replay-response-validation-lax: a key the auth headers add makes the init keyed', () => {
  const hookManager = (name = 'x-idempotency-key', value = KEY) =>
    new UploadManager(createHttpClient({ baseUrl: 'https://api.test/files', getAuthHeaders: async () => ({ [name]: value }) }));

  it.each(['x-idempotency-key', 'X-Idempotency-Key'])('finishes a completionStarted replay of a %s auth header without signing a part', async (name) => {
    mockFetch
      .mockResolvedValueOnce(jsonResponse({ ok: true, data: { uploadSessionId: 'ups_1', status: 'in_progress', completionStarted: true, totalParts: 1, chunkSizeBytes: 100 } }))
      .mockResolvedValueOnce(jsonResponse({ ok: true, data: { fileId: FILE_ID, versionId: 'ver_1' } }));

    const result = await hookManager(name).startUpload(unkeyedInput);

    expect(result).toEqual({ fileId: FILE_ID, versionId: 'ver_1' });
    expect(requestHeaders(0).get('x-idempotency-key')).toBe(KEY);
    expect(requestUrls()).toEqual(['https://api.test/files/upload/init', 'https://api.test/files/upload/ups_1/complete']);
  });

  // U+00A0 is not HTTP whitespace: Fetch sends it, so the init is keyed on the wire.
  it.each([KEY, '\u00a0'])('reads the status of an in-progress replay of the auth key %j and sends only the missing parts', async (value) => {
    mockFetch
      .mockResolvedValueOnce(jsonResponse({ ok: true, data: { uploadSessionId: 'ups_1', status: 'in_progress', totalParts: 2, chunkSizeBytes: 5 } }))
      .mockResolvedValueOnce(jsonResponse({ ok: true, data: { status: 'in_progress', recordedParts: [1], totalParts: 2, chunkSizeBytes: 5, fileSize: 10 } }))
      .mockResolvedValueOnce(jsonResponse({ url: 'https://storage.test/part2' }))
      .mockResolvedValueOnce(jsonResponse({}, 200, { ETag: '"etag-2"' }))
      .mockResolvedValueOnce(jsonResponse({ recorded: true }))
      .mockResolvedValueOnce(jsonResponse({ fileId: FILE_ID, versionId: 'ver_1' }));

    const result = await hookManager(undefined, value).startUpload(unkeyedInput);

    expect(result).toEqual({ fileId: FILE_ID, versionId: 'ver_1' });
    expect(requestUrls()).toEqual([
      'https://api.test/files/upload/init',
      'https://api.test/files/upload/ups_1/status',
      'https://api.test/files/upload/ups_1/parts/2/sign',
      'https://storage.test/part2',
      'https://api.test/files/upload/ups_1/parts/2/complete',
      'https://api.test/files/upload/ups_1/complete',
    ]);
  });

  it.each([KEY, '\u00a0'])('reads the status of a statusless replay of the auth key %j before any part: on a session-binding server, a completed session is finished by a completion naming it', async (value) => {
    mockFetch
      .mockResolvedValueOnce(jsonResponse({ ok: true, data: { uploadSessionId: 'ups_1', uploadMode: 'multipart', chunkSizeBytes: 5, totalParts: 2, expiresAt: '2030-01-01T00:00:00.000Z' } }))
      .mockResolvedValueOnce(jsonResponse({ ok: true, data: { uploadSessionId: 'ups_1', fileId: FILE_ID, status: 'completed', totalParts: 2, chunkSizeBytes: 5, fileSize: 10, recordedParts: [1, 2] } }))
      .mockResolvedValueOnce(jsonResponse({ ok: true, data: { uploadSessionId: 'ups_1', fileId: FILE_ID, versionId: 'ver_1' } }))
      .mockResolvedValueOnce(jsonResponse({ ok: true, data: { fileId: FILE_ID, versionId: 'ver_1' } }));

    await expect(hookManager(undefined, value).startUpload(unkeyedInput)).resolves.toEqual({ fileId: FILE_ID, versionId: 'ver_1' });
    expect(requestUrls()).toEqual(['https://api.test/files/upload/init', 'https://api.test/files/upload/ups_1/status', 'https://api.test/files/upload/ups_1/complete', 'https://api.test/files/' + FILE_ID + '/versions/ver_1']);
  });

  it.each([KEY, '\u00a0'])('refuses the statusless (0.7.3) completed replay of the auth key %j when its completion does not name the session', async (value) => {
    mockFetch
      .mockResolvedValueOnce(jsonResponse({ ok: true, data: { uploadSessionId: 'ups_1', uploadMode: 'multipart', chunkSizeBytes: 5, totalParts: 2, expiresAt: '2030-01-01T00:00:00.000Z' } }))
      .mockResolvedValueOnce(jsonResponse({ ok: true, data: { uploadSessionId: 'ups_1', fileId: FILE_ID, status: 'completed', totalParts: 2, chunkSizeBytes: 5, fileSize: 10, recordedParts: [1, 2] } }))
      .mockResolvedValueOnce(jsonResponse({ ok: true, data: { fileId: FILE_ID, versionId: 'ver_2' } }))
      .mockResolvedValueOnce(jsonResponse({ ok: true, data: { fileId: FILE_ID, versionId: 'ver_2' } }));

    const error = await hookManager(undefined, value).startUpload(unkeyedInput).catch((e: unknown) => e);

    expect((error as { code?: string }).code).toBe(REPLAY_OUTCOME_UNCONFIRMED_ERROR);
    expect(requestUrls()).toEqual(['https://api.test/files/upload/init', 'https://api.test/files/upload/ups_1/status', 'https://api.test/files/upload/ups_1/complete']);
  });

  it.each(['', ' ', '\t', ' \t '])('still refuses a non-pending init when the auth headers send the empty key %j (Fetch trims it)', async (value) => {
    mockFetch.mockResolvedValueOnce(jsonResponse({ ok: true, data: { uploadSessionId: 'ups_1', status: 'in_progress', completionStarted: true, totalParts: 1, chunkSizeBytes: 100 } }));
    const emptyKey = new UploadManager(createHttpClient({ baseUrl: 'https://api.test/files', getAuthHeaders: async () => ({ 'x-idempotency-key': value }) }));

    const error = await emptyKey.startUpload(unkeyedInput).catch((e: unknown) => e);

    expect((error as { code?: string }).code).toBe(UPLOAD_RESULT_INVALID_ERROR);
    expect(requestUrls()).toEqual(['https://api.test/files/upload/init']);
  });
});

describe('client-replay-response-validation-lax: a keyed init naming another file is never adopted', () => {
  it('leaves the handle without the refused session or its token', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse({ ok: true, data: { uploadSessionId: 'ups_1', uploadSessionToken: 'upls_test-token', status: 'in_progress', fileId: 'file_00000000000000000000000000000002', totalParts: 1, chunkSizeBytes: 100 } }));
    const handle = createFileFnClient({ baseUrl: 'https://api.test/files' }).uploadFile(replayInput);

    await expect(handle.done()).rejects.toMatchObject({ code: UPLOAD_RESULT_INVALID_ERROR });
    expect(handle.uploadSessionId).toBeFalsy();
    expect((handle as { uploadSessionToken?: string }).uploadSessionToken).toBeUndefined();
    expect(requestUrls()).toEqual(['https://api.test/files/upload/init']);
  });

  it('refuses a completed init of an auth-header key naming another file before the handle or the manager adopts it', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse({ ok: true, data: { uploadSessionId: 'ups_1', uploadSessionToken: 'upls_test-token', status: 'completed', fileId: 'file_00000000000000000000000000000002', versionId: 'ver_1', versionConfirmed: true, totalParts: 1, chunkSizeBytes: 100 } }));
    const manager = new UploadManager(createHttpClient({ baseUrl: 'https://api.test/files', getAuthHeaders: async () => ({ 'x-idempotency-key': KEY }) }));
    const handle = manager.createHandle(unkeyedInput, (h) => manager.startUpload(unkeyedInput, h));

    await expect(handle.done()).rejects.toMatchObject({ code: 'FILEFN_CLIENT_FILE_ID_MISMATCH' });
    expect(handle.uploadSessionId).toBeFalsy();
    expect(handle.uploadSessionToken).toBeUndefined();
    expect((manager as unknown as { session: unknown }).session).toBeNull();
    expect(requestUrls()).toEqual(['https://api.test/files/upload/init']);
  });
});

describe('client-upload-refusal-body-abort-swallowed: an abort while a refusal body is read', () => {
  const refusal = (text: () => Promise<string>) => ({ ok: false, status: 400, statusText: 'Bad Request', headers: new Headers(), text, json: text });

  it('rejects done() with the AbortError, not an HTTP error', async () => {
    const handle = createFileFnClient({ baseUrl: 'https://api.test/files' }).uploadFile(unkeyedInput);
    mockFetch.mockResolvedValueOnce(
      refusal(() => {
        handle.abort();
        return Promise.reject(new DOMException('Aborted', 'AbortError'));
      }),
    );

    const error = await handle.done().catch((e: unknown) => e);

    expect((error as { name?: string }).name).toBe('AbortError');
    expect(error).not.toBeInstanceOf(FileFnHttpError);
  });

  it('keeps an uncoded HTTP error for another body read failure', async () => {
    mockFetch.mockResolvedValueOnce(refusal(() => Promise.reject(new TypeError('body stream failed'))));

    const error = await manager().startUpload(unkeyedInput).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(FileFnHttpError);
    expect((error as FileFnHttpError).status).toBe(400);
    expect((error as FileFnHttpError).code).toBeUndefined();
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });
});
