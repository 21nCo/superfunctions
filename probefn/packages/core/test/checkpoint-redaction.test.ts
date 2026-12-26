import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { CheckpointManifest } from '@probefn/contracts';
import { ArtifactStore } from '@probefn/storage';

import { expectCheckpointFilesAbsent, readCheckpointJson } from '../../../test/checkpoints.js';
import {
  CapturedCheckpointAccessibility, CapturedCheckpointDom, createCheckpoint, recordCheckpointMetadataRedactions,
  type CheckpointCaptureSource,
} from '../src/checkpoints.js';

const password = 'test-password-value';
const bearer = 'test-bearer-value';

describe('checkpoint redaction', () => {
  let root: string;
  let store: ArtifactStore;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'probefn-checkpoint-redaction-'));
    store = new ArtifactStore({ repoRoot: root });
  });
  afterEach(() => rm(root, { recursive: true, force: true }));

  const capture = (source: Partial<CheckpointCaptureSource>) => createCheckpoint({
    repoRoot: root, artifactStore: store, sessionId: 'sess_example', runId: 'run_example', name: 'form', browser: 'chromium',
    delta: { newConsoleErrors: 0, newPageErrors: 0, newNetworkFailures: 0 },
    source: {
      url: () => 'about:blank',
      viewportSize: () => ({ width: 10, height: 10 }),
      screenshot: async () => Buffer.from('png'),
      domSnapshot: async () => `<input type="password" value="${password}"><p>Bearer ${bearer}</p><p>Public</p>`,
      accessibilitySnapshot: async () => new CapturedCheckpointAccessibility(
        `- textbox "Password": ${password}\n- paragraph: Bearer ${bearer}\n- paragraph: Public`, [password], 0,
      ),
      layoutSnapshot: async () => recordCheckpointMetadataRedactions({ elements: [{ text: password }, { text: 'Public' }] }, 0),
      ...source,
    },
  });

  it('writes masked password and bearer values and records how many were replaced', async () => {
    await capture({});
    const paths = store.getCheckpointPaths('run_example', 'form');

    expect(await readCheckpointJson(root, paths.domPath))
      .toBe('<input type="password" value="[REDACTED]"><p>Bearer [REDACTED]</p><p>Public</p>');
    expect(await readCheckpointJson(root, paths.layoutPath)).toEqual({ elements: [{ text: '[REDACTED]' }, { text: 'Public' }] });
    for (const file of [paths.domPath, paths.axPath, paths.layoutPath, paths.manifestPath]) {
      const written = await readFile(path.join(root, file), 'utf8');
      expect(written).not.toContain(password);
      expect(written).not.toContain(bearer);
    }

    const manifest = await readCheckpointJson<CheckpointManifest>(root, paths.manifestPath);
    expect(manifest.artifacts.map(({ kind, redactionCount }) => [kind, redactionCount])).toEqual([
      ['screenshot', undefined], ['dom', 2], ['ax', 2], ['layout', 1],
    ]);
    expect(manifest.redactionCount).toBe(5);
  });

  it.each<[string, Partial<CheckpointCaptureSource>]>([
    ['its HTML ends inside a tag', { domSnapshot: async () => `<input type="password" value="${password}"` }],
    ['its accessibility capture is not bound to the password field', { accessibilitySnapshot: async () => `- textbox: ${password}` }],
  ])('writes nothing when a capture cannot be redacted safely because %s', async (_, source) => {
    const write = vi.spyOn(store, 'writeArtifact');
    await expect(capture(source)).rejects.toMatchObject({ code: 'E_CHECKPOINT_CAPTURE_FAILED' });
    expect(write).not.toHaveBeenCalled();
    await expectCheckpointFilesAbsent(root, store.getCheckpointPaths('run_example', 'form'));
  });

  it('masks DOM copies of values sampled outside the markup', async () => {
    const shadow = 'test-shadow-value';
    const frame = 'test-frame-value';
    await capture({
      domSnapshot: async () => new CapturedCheckpointDom(`<p title="${shadow}">Copy ${shadow}</p><p>${frame}</p>`, new Map(), [shadow]),
      accessibilitySnapshot: async () => new CapturedCheckpointAccessibility('- paragraph: Public', [frame], 0),
    });
    const paths = store.getCheckpointPaths('run_example', 'form');
    expect(await readCheckpointJson(root, paths.domPath))
      .toEqual({ html: '<p title="[REDACTED]">Copy [REDACTED]</p><p>[REDACTED]</p>' });
  });

  it('counts a capture mask once when a credential pattern also covers it', async () => {
    const marker = '00000000-0000-4000-8000-000000000001';
    const rows = [`TOKEN=${marker}`, `TOKEN=${marker}-tail`, `Bearer ${marker}`, `Code ${marker}`, 'Literal [REDACTED]'];
    const snapshot = rows.map(row => `- paragraph: ${row}`).join('\n');
    await capture({
      accessibilitySnapshot: async () => new CapturedCheckpointAccessibility(
        snapshot.replaceAll(marker, '[REDACTED]'), [password], 4, { snapshot, marker },
      ),
      layoutSnapshot: async () => recordCheckpointMetadataRedactions(
        { elements: rows.map(text => ({ text })) }, 4, [], marker,
      ),
    });
    const paths = store.getCheckpointPaths('run_example', 'form');
    expect(await readCheckpointJson(root, paths.layoutPath)).toEqual({
      elements: ['TOKEN=[REDACTED]', 'TOKEN=[REDACTED]', 'Bearer [REDACTED]', 'Code [REDACTED]', 'Literal [REDACTED]']
        .map(text => ({ text })),
    });
    const manifest = await readCheckpointJson<CheckpointManifest>(root, paths.manifestPath);
    expect(manifest.artifacts.filter(({ kind }) => kind === 'ax' || kind === 'layout').map(entry => entry.redactionCount)).toEqual([4, 4]);
  });

  it('rejects a DOM capture with an unattributed live control sample before writing', async () => {
    const write = vi.spyOn(store, 'writeArtifact');
    await expect(capture({
      domSnapshot: async () => new CapturedCheckpointDom('<button>Public</button>', new Map([[8, { start: 0, value: password }]])),
    })).rejects.toMatchObject({ code: 'E_CHECKPOINT_CAPTURE_FAILED' });
    expect(write).not.toHaveBeenCalled();
    await expectCheckpointFilesAbsent(root, store.getCheckpointPaths('run_example', 'form'));
  });
});
