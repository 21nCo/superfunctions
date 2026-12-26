import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { CheckpointManifest } from '@probefn/contracts';
import { ArtifactStore } from '@probefn/storage';

import { expectCheckpointFilesAbsent, readCheckpointJson } from '../../../test/checkpoints.js';
import {
  CapturedCheckpointAccessibility, CapturedCheckpointDom, createCheckpoint, recordCheckpointMetadataRedactions,
  type CheckpointCaptureSource, type CreateCheckpointOptions,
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

  const capture = (
    source: Partial<CheckpointCaptureSource>, options: Partial<CreateCheckpointOptions> = {},
  ) => createCheckpoint({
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
    ...options,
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

  it('masks bare copies of a bearer credential, authorization attributes and api_key fields in the DOM', async () => {
    const attribute = (name: string, value: string) => `${name}="${value}"`;
    await capture({
      domSnapshot: async () => `<p>Bearer ${bearer}</p><p title="${bearer}">Copy ${bearer}</p>`
        + `<div ${attribute('authorization', 'Basic example')}>Public</div>`
        + `<input type="text" name="api_key" ${attribute('value', 'example')}>`,
    });
    const paths = store.getCheckpointPaths('run_example', 'form');
    expect(await readCheckpointJson(root, paths.domPath)).toBe(
      '<p>Bearer [REDACTED]</p><p title="[REDACTED]">Copy [REDACTED]</p>'
      + `<div ${attribute('authorization', '[REDACTED]')}>Public</div>`
      + `<input type="text" name="api_key" ${attribute('value', '[REDACTED]')}>`,
    );
  });

  it('masks a value sampled by one metadata capture in every snapshot', async () => {
    const layoutOnly = 'test-layout-only-value';
    const stylesOnly = 'test-styles-only-value';
    const text = `Copies ${layoutOnly} ${stylesOnly}`;
    await capture({
      layoutSnapshot: async () => recordCheckpointMetadataRedactions({ elements: [{ text }] }, 0, [layoutOnly]),
      stylesSnapshot: async () => recordCheckpointMetadataRedactions({ elements: [{ text }] }, 0, [stylesOnly]),
    }, { includeStyles: true });
    const paths = store.getCheckpointPaths('run_example', 'form');
    for (const file of [paths.layoutPath, paths.stylesPath]) {
      expect(await readCheckpointJson(root, file)).toEqual({ elements: [{ text: 'Copies [REDACTED] [REDACTED]' }] });
    }
  });

  it('masks credentials in the manifest URL', async () => {
    const query = (value: string) => ['view=public', ['token', value].join('=')].join('&');
    await capture({ url: () => `http://127.0.0.1/reset/${password}?${query('example')}` });
    const { manifestPath } = store.getCheckpointPaths('run_example', 'form');
    expect((await readCheckpointJson<CheckpointManifest>(root, manifestPath)).url)
      .toBe(`http://127.0.0.1/reset/[REDACTED]?${query('[REDACTED]')}`);
  });

  it('masks an application session ID in snapshots that redact sensitive keys', async () => {
    await capture({
      layoutSnapshot: async () => recordCheckpointMetadataRedactions({ sessionId: 'test-app-session', text: 'Public' }, 0),
    }, { redactSensitiveSnapshotKeys: true });
    const { layoutPath } = store.getCheckpointPaths('run_example', 'form');
    expect(await readCheckpointJson(root, layoutPath)).toEqual({ sessionId: '[REDACTED]', text: 'Public' });
  });

  it.each<[string, Partial<CheckpointCaptureSource>]>([
    ['only accessibility reports a sensitive control and layout is not bound to it', {
      domSnapshot: async () => '<p>Public</p>', layoutSnapshot: async () => ({ elements: [{ text: 'Public' }] }),
    }],
    ['its control values exceed the matcher limit', {
      accessibilitySnapshot: async () => new CapturedCheckpointAccessibility('- paragraph: Public',
        Array.from({ length: 9 }, (_, index) => String(index).repeat(1024 * 1024)), 0),
    }],
  ])('rejects a capture before writing when %s', async (_, source) => {
    const write = vi.spyOn(store, 'writeArtifact');
    await expect(capture(source)).rejects.toMatchObject({ code: 'E_CHECKPOINT_CAPTURE_FAILED' });
    expect(write).not.toHaveBeenCalled();
    await expectCheckpointFilesAbsent(root, store.getCheckpointPaths('run_example', 'form'));
  });

  it('keeps memory growth under 128 MiB while redacting and serializing a 1 MiB value', async () => {
    const value = 'ab'.repeat(512 * 1024);
    const layout = recordCheckpointMetadataRedactions({ elements: [{ text: `Before ${value} Public` }] }, 0);
    const { stringify } = JSON;
    const { join } = Array.prototype;
    globalThis.gc?.();
    const before = process.memoryUsage();
    let samples = 0;
    let peak = 0;
    const sample = () => {
      const usage = process.memoryUsage();
      samples++;
      peak = Math.max(peak, usage.heapUsed - before.heapUsed + usage.arrayBuffers - before.arrayBuffers);
    };
    // Every redacted text is joined and every snapshot is stringified while its scan buffers are still referenced.
    const spies = [
      vi.spyOn(Array.prototype, 'join').mockImplementation(function (this: unknown[], separator) {
        const joined = join.call(this, separator);
        if (joined.length >= 1024) sample();
        return joined;
      }),
      vi.spyOn(JSON, 'stringify').mockImplementation((...args: Parameters<typeof stringify>) => {
        const json = stringify(...args);
        sample();
        return json;
      }),
    ];
    try {
      await capture({
        domSnapshot: async () => `<input type="password" value="${value}"><p>${value}</p>`,
        accessibilitySnapshot: async () => new CapturedCheckpointAccessibility(`- textbox "Password": ${value}`, [value], 0),
        layoutSnapshot: async () => layout,
      });
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    expect(samples).toBeGreaterThan(3);
    expect(peak).toBeLessThan(128 * 1024 * 1024);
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
