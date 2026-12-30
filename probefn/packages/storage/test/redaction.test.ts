import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { isProbefnError } from '@probefn/contracts/errors';
import { expectCpuTimeBelow } from '../../../test/checkpoints.js';
import { ArtifactStore } from '../src/artifact-store.js';
import { redactSensitiveData, redactSnapshotText, snapshotAttributeRedactions } from '../src/redaction.js';

describe('redactSensitiveData', () => {
  it('redacts headers, cookies, bearer tokens, and env-like output', () => {
    const input = {
      headers: {
        authorization: 'Bearer super-secret-token',
        'x-trace-id': 'trace_123',
      },
      cookie: 'session=abc123',
      logLine: `API_KEY=${['sk', 'test', '123456'].join('_')}`,
      nested: {
        message: `Deploy used ${['ghp', 'secretvalue'].join('_')}`,
      },
    };

    expect(redactSensitiveData(input)).toMatchSnapshot();
  });

  it.each([
    ['password=synthetic-password token=synthetic-token', 'password=[REDACTED] token=[REDACTED]'],
    ['Db_PaSsWoRd=synthetic-password api_Key=synthetic-key', 'Db_PaSsWoRd=[REDACTED] api_Key=[REDACTED]'],
    ['cookie=synthetic-cookie app_session_id=synthetic-session client_secret=synthetic-secret', 'cookie=[REDACTED] app_session_id=[REDACTED] client_secret=[REDACTED]'],
    ['authorization: bearer synthetic-token', 'authorization: Bearer [REDACTED]'],
    ['authorization: bEaReR synthetic-token', 'authorization: Bearer [REDACTED]'],
  ])('redacts credential casing in unstructured event text: %s', (line, expected) => {
    const input = { line, message: 'PORT=3100 status=ready trace_id=abc' };
    const result = redactSensitiveData(input);
    expect(result.value).toEqual({ line: expected, message: input.message });
    expect(result.redactionCount).toBe(1);
    expect(result.redactedPaths).toEqual(['line']);
    expect(input.line).toBe(line);
    expect(JSON.stringify(result.value)).not.toContain('synthetic-');
  });

  it('redacts mixed-case credentials throughout nested arrays without retaining regexp state', () => {
    const input = { events: [
      { text: 'Password=synthetic-one' },
      { text: 'password=synthetic-two TOKEN=synthetic-three' },
      { text: 'bearer synthetic-four' },
    ] };
    const expected = { events: [
      { text: 'Password=[REDACTED]' },
      { text: 'password=[REDACTED] TOKEN=[REDACTED]' },
      { text: 'Bearer [REDACTED]' },
    ] };
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(redactSensitiveData(input)).toEqual({ value: expected, redactionCount: 3,
        redactedPaths: ['events[0].text', 'events[1].text', 'events[2].text'] });
    }
  });

  it('keeps exact ProbeFn identifiers while still checking their values and surrounding keys', () => {
    const identifiers = {
      sessionId: 'sess_example',
      runId: 'run_example',
      checkpointId: 'chk_example',
      sinkId: 'sink_example',
      profileId: 'profile_example',
    };
    expect(redactSensitiveData({
      runMetadata: identifiers,
      sessionIdentifier: 'test-other-session',
      SessionId: 'test-mixed-case-session',
      user: { sessionId: 'Bearer test-identifier-value' },
    })).toEqual({
      value: {
        runMetadata: identifiers,
        sessionIdentifier: '[REDACTED]',
        SessionId: '[REDACTED]',
        user: { sessionId: 'Bearer [REDACTED]' },
      },
      redactionCount: 3,
      redactedPaths: ['sessionIdentifier', 'SessionId', 'user.sessionId'],
    });
  });

  it('masks application session IDs in caller-supplied data and persisted events', async () => {
    const event = { type: 'custom', payload: { sessionId: 'test-app-session', runId: 'run_example' } };
    const expected = { type: 'custom', payload: { sessionId: '[REDACTED]', runId: 'run_example' } };
    expect(redactSensitiveData(event, { keepProbefnIds: false })).toEqual({
      value: expected, redactionCount: 1, redactedPaths: ['payload.sessionId'],
    });

    const repoRoot = await mkdtemp(path.join(tmpdir(), 'probefn-event-redaction-'));
    try {
      const sink = new ArtifactStore({ repoRoot }).createEventSink('run_example', 'console', 'events');
      await sink.append(event);
      const written = await readFile(path.join(repoRoot, sink.getCurrentRelativePath()), 'utf8');
      expect(JSON.parse(written)).toEqual(expected);
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });

  it('masks a whole authorization attribute', () => {
    const value = 'Basic test-basic-value';
    expect(snapshotAttributeRedactions('authorization', value)).toEqual([{ start: 0, end: value.length }]);
    expect(snapshotAttributeRedactions('title', value)).toEqual([]);
  });

  it('redacts 1 MiB of adversarial credential text in under 500 ms of CPU time', () => {
    const suffix = '!=API_TOKEN=test-credential';
    const padding = 'token'.repeat(209_710).slice(1);
    const text = padding + suffix;
    expect(Buffer.byteLength(text)).toBe(1024 * 1024);
    const started = process.cpuUsage();
    const result = redactSnapshotText(text);
    expectCpuTimeBelow(started, 500);
    expect(result).toEqual({ value: `${padding}!=API_TOKEN=[REDACTED]`, redactionCount: 1 });
  });

  it('fails safely on circular objects', () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;

    try {
      redactSensitiveData(circular);
      throw new Error('Expected circular redaction to fail.');
    } catch (error) {
      expect(isProbefnError(error)).toBe(true);
      expect(error).toMatchObject({
        code: 'E_REDACTION_FAILURE',
        message: 'Redaction pipeline failed before sensitive data could be persisted safely.',
      });
    }
  });
});
