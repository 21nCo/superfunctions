import { tmpdir } from 'node:os';
import { expect, it } from 'vitest';
import { ArtifactCapTracker, ArtifactStore, NdjsonEventSink } from '../src/index.js';

it.each(['../../../../../../outside', '../escape', '.', '..', '/absolute', 'folder/name'])('rejects event sink identifier %s before a sink can write', baseName => {
  expect(() => new NdjsonEventSink({ repoRoot: tmpdir(), relativeDirectory: '.artifacts/runs/valid/events', baseName, capTracker: new ArtifactCapTracker() }))
    .toThrow('Event sink name must be a non-reserved path segment.');
  expect(() => new ArtifactStore({ repoRoot: tmpdir() }).createEventSink('valid', baseName, 'events'))
    .toThrow('Event sink name must be a non-reserved path segment.');
});

it.each(['network.errors_v2', 'browser-console'])('preserves valid event sink name %s', name => {
  const sink = new ArtifactStore({ repoRoot: tmpdir() }).createEventSink('run-1', name, 'events');
  expect(sink.getCurrentRelativePath()).toBe(`.artifacts/runs/run-1/events/${name}.ndjson`);
});

it('accepts artifact identifiers up to the shared limit and rejects longer ones', async () => {
  const { assertArtifactIdentifier, MAX_ARTIFACT_IDENTIFIER_LENGTH } = await import('../src/manifest-writer.js');
  expect(MAX_ARTIFACT_IDENTIFIER_LENGTH).toBe(128);
  expect(() => assertArtifactIdentifier('r'.repeat(128), 'Run id')).not.toThrow();
  expect(() => assertArtifactIdentifier('r'.repeat(129), 'Run id')).toThrow(/at most 128 characters/);
});

it('builds child identifiers within the shared limit for any parent id length', async () => {
  const { assertArtifactIdentifier, childArtifactIdentifier, MAX_ARTIFACT_IDENTIFIER_LENGTH } = await import('../src/manifest-writer.js');
  expect(childArtifactIdentifier('short', 'mcp', 'abc')).toBe('short__mcp__abc');
  const uuid = '123e4567-e89b-12d3-a456-426614174000';
  const long = 's'.repeat(MAX_ARTIFACT_IDENTIFIER_LENGTH);
  const child = childArtifactIdentifier(long, 'resident', uuid);
  expect(child.length).toBeLessThanOrEqual(MAX_ARTIFACT_IDENTIFIER_LENGTH);
  expect(child.endsWith(`__resident__${uuid}`)).toBe(true);
  expect(() => assertArtifactIdentifier(child, 'Session id')).not.toThrow();
  // Long parents that share a prefix stay distinct.
  expect(childArtifactIdentifier(`${long.slice(0, 120)}aaaaaaaa`, 'mcp', uuid)).not.toBe(childArtifactIdentifier(`${long.slice(0, 120)}bbbbbbbb`, 'mcp', uuid));
});
