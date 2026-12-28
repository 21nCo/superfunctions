import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { CheckpointManifest } from '@probefn/contracts';
import { ArtifactStore, snapshotTextRedactions, type SnapshotCredentialSpan } from '@probefn/storage';

import { scanCheckpointHtml } from '../../../test/checkpoint-redaction.js';
import { expectCheckpointFilesAbsent, expectCpuTimeBelow, readCheckpointJson } from '../../../test/checkpoints.js';
import { createCheckpointValueRedactor } from '../src/checkpoint-redaction.js';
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

  it('masks short sampled values that make up a whole text field and keeps other text', async () => {
    const code = '000001';
    const text = (value: string) => ({ name: value, text: value });
    await capture({
      domSnapshot: async () => `<input name="otp" value="${code}"><input type="hidden" name="csrf" value="ab12">`
        + `<p>\n  ${code}\n</p><p title="${code}">Sent <b>${code}</b></p><p id="ab12">ab12</p><p>Order ${code}2</p>`
        + '<input name="otp" value="42"><p>42</p>',
      accessibilitySnapshot: async () => new CapturedCheckpointAccessibility(
        `- paragraph: "${code}"\n- paragraph: ab12\n- paragraph: Order ${code}2\n- paragraph: "42"`, [code, '42'], 0,
      ),
      layoutSnapshot: async () => recordCheckpointMetadataRedactions(
        { elements: [text(code), text('ab12'), text(`Order ${code}2`), text('42')] }, 0,
      ),
    });
    const paths = store.getCheckpointPaths('run_example', 'form');
    expect(await readCheckpointJson(root, paths.domPath)).toBe(
      '<input name="otp" value="[REDACTED]"><input type="hidden" name="csrf" value="[REDACTED]">'
      + '<p>\n  [REDACTED]\n</p><p title="[REDACTED]">Sent <b>[REDACTED]</b></p><p id="ab12">[REDACTED]</p>'
      + `<p>Order ${code}2</p><input name="otp" value="[REDACTED]"><p>42</p>`,
    );
    expect(await readCheckpointJson(root, paths.axPath)).toEqual({
      snapshot: `- paragraph: "[REDACTED]"\n- paragraph: "[REDACTED]"\n- paragraph: Order ${code}2\n- paragraph: "42"`,
    });
    expect(await readCheckpointJson(root, paths.layoutPath)).toEqual({
      elements: [text('[REDACTED]'), text('[REDACTED]'), text(`Order ${code}2`), text('42')],
    });
  });

  it('masks copies of a short hidden value without requiring a bound accessibility capture', async () => {
    await capture({
      domSnapshot: async () => '<input type="hidden" name="csrf" value="ab12"><p>Public</p>',
      accessibilitySnapshot: async () => '- paragraph: ab12\n- paragraph: Public',
      layoutSnapshot: async () => ({ elements: [{ text: 'ab12' }, { text: 'Public' }] }),
    });
    const paths = store.getCheckpointPaths('run_example', 'form');
    expect(await readCheckpointJson(root, paths.axPath)).toBe('- paragraph: "[REDACTED]"\n- paragraph: Public');
    expect(await readCheckpointJson(root, paths.layoutPath)).toEqual({ elements: [{ text: '[REDACTED]' }, { text: 'Public' }] });
  });

  it('masks copies of a sensitive attribute value and of its credential', async () => {
    const credential = Buffer.from('test-user:test-password').toString('base64');
    const header = `Basic ${credential}`;
    await capture({
      domSnapshot: async () => `<div authorization="${header}" data-has-token="true">Sent ${header}</div><p>Decoded ${credential}</p><p>true</p>`,
      layoutSnapshot: async () => recordCheckpointMetadataRedactions({ elements: [{ text: `Sent ${header}` }, { text: 'true' }] }, 0),
    });
    const paths = store.getCheckpointPaths('run_example', 'form');
    expect(await readCheckpointJson(root, paths.domPath)).toBe(
      '<div authorization="[REDACTED]" data-has-token="[REDACTED]">Sent [REDACTED]</div><p>Decoded [REDACTED]</p><p>true</p>',
    );
    expect(await readCheckpointJson(root, paths.layoutPath)).toEqual({ elements: [{ text: 'Sent [REDACTED]' }, { text: 'true' }] });
  });

  it.each<[string, string, string]>([
    ['an ordinary attribute', '<i title="Bearer ', '">Public</i>'],
    ['an attribute with an encoded prefix', '<i title="Bearer&#32;', '">Public</i>'],
    ['an attribute whose name masks all of it', '<i data-key="Bearer ', '">Public</i>'],
    ['an assignment in an attribute', '<i title="TOKEN=', '">Public</i>'],
    ['a quoted assignment in a script attribute', `<i onclick="TOKEN='`, `';run()">Public</i>`],
    ['a URL parameter before another one', '<a href="/next?token=', '&amp;view=public#top">Public</a>'],
    ['a URL parameter after another sensitive one', '<a href="/next?session=1&amp;token=', '">Public</a>'],
    ['a URL in a style attribute', '<i style="background:url(/image?token=', ')">Public</i>'],
    ['a comment', '<!-- Bearer ', ' --><i>Public</i>'],
    ['a tag inside a comment', '<!-- <a href="/next?token=', '">Next</a> --><i>Public</i>'],
    ['a document type', '<!DOCTYPE html SYSTEM "/next?token=', '"><i>Public</i>'],
    ['an embedded document', `<iframe srcdoc="<i title='Bearer `, `'>Public</i>"></iframe>`],
    ['fallback markup', '<noscript><i title="Bearer&#32;', '">Public</i></noscript>'],
    ['a control inside a text element', '<style><input title="Bearer&#32;', '"></style>'],
    ['a cut-off control inside a text element', '<style><input title="Bearer&#32;', '</style>'],
  ])('masks bare copies of a credential recognized in %s in every snapshot', async (_, before, after) => {
    const value = 'test-markup-credential';
    const elements = [{ name: value, text: `Copy ${value}` }, { text: 'Public' }];
    await capture({
      domSnapshot: async () => `${before}${value}${after}<p title="${value}">Copy ${value}</p><!-- ${value} --><p>Public</p>`,
      accessibilitySnapshot: async () => new CapturedCheckpointAccessibility(`- paragraph: Copy ${value}\n- paragraph: Public`, [], 0),
      layoutSnapshot: async () => recordCheckpointMetadataRedactions({ elements }, 0),
      stylesSnapshot: async () => recordCheckpointMetadataRedactions({ elements }, 0),
    }, { includeStyles: true });
    const { domPath, axPath, layoutPath, stylesPath } = store.getCheckpointPaths('run_example', 'form');
    const dom = await readCheckpointJson<string>(root, domPath);
    expect(dom).not.toContain(value);
    expect(dom.endsWith('<p title="[REDACTED]">Copy [REDACTED]</p><!-- [REDACTED] --><p>Public</p>')).toBe(true);
    expect(await readCheckpointJson(root, axPath)).toEqual({ snapshot: '- paragraph: "Copy [REDACTED]"\n- paragraph: Public' });
    for (const file of [layoutPath, stylesPath]) {
      expect(await readCheckpointJson(root, file))
        .toEqual({ elements: [{ name: '[REDACTED]', text: 'Copy [REDACTED]' }, { text: 'Public' }] });
    }
  });

  const escapeHtml = (text: string) => text.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;');
  const attributePosition = (name: string) => (text: string) => `<i ${name}="${escapeHtml(text)}">Public</i>`;
  const positions: Array<[string, (text: string, split: number) => string]> = [
    ['paragraph', text => `<p>${escapeHtml(text)}</p>`],
    ['script text', text => `<script>${text}</script>`],
    ['text split over nodes', (text, split) => `<p>${escapeHtml(text.slice(0, split))}<b>${escapeHtml(text.slice(split))}</b></p>`],
    ['comment', text => `<!-- ${text} -->`],
    ['ordinary attribute', attributePosition('title')],
    ['onclick', attributePosition('onclick')],
    ['href', text => `<a href="${escapeHtml(text)}">Public</a>`],
    ['key-named attribute', attributePosition('data-access-key')],
  ];
  // Capture a page that also shows the value on its own, and list the files that still hold it.
  const filesWithCopy = async (markup: string, value: string) => {
    const elements = [{ name: value, text: `Copy ${value}` }, { text: 'Public' }];
    await capture({
      domSnapshot: async () => `${markup}<p title="${value}">Copy ${value}</p><!-- ${value} --><p>Public</p>`,
      accessibilitySnapshot: async () => new CapturedCheckpointAccessibility(`- paragraph: Copy ${value}\n- paragraph: Public`, [], 0),
      layoutSnapshot: async () => recordCheckpointMetadataRedactions({ elements }, 0),
      stylesSnapshot: async () => recordCheckpointMetadataRedactions({ elements }, 0),
    }, { includeStyles: true });
    const { domPath, axPath, layoutPath, stylesPath } = store.getCheckpointPaths('run_example', 'form');
    const files = await Promise.all(Object.entries({ dom: domPath, ax: axPath, layout: layoutPath, styles: stylesPath })
      .map(async ([kind, file]) => ({ kind, text: await readFile(path.join(root, file), 'utf8') })));
    for (const { text } of files) expect(text).toContain('Public');
    return files.filter(({ text }) => text.includes(value)).map(({ kind }) => kind);
  };

  it.each<[string, string, (value: string) => string]>([
    ['double quotes and a semicolon', 'test-matrix-credential', value => `API_TOKEN="${value}";`],
    ['single quotes and code', 'test-matrix-credential', value => `API_TOKEN='${value}';run()`],
    ['back quotes', 'test-matrix-credential', value => `API_TOKEN=\`${value}\`;`],
    ['escaped quotes', 'test-matrix-credential', value => `API_TOKEN=\\"${value}\\",`],
    ['encoded quotes', 'test-matrix-credential', value => `API_TOKEN=&quot;${value}&quot;;`],
    ['quotes around separators', 'test;matrix,credential', value => `API_TOKEN="${value}";`],
    ['the end of a sentence', 'test-matrix-credential', value => `Set API_TOKEN=${value}.`],
    ['a following URL parameter', 'test-matrix-credential', value => `/next?token=${value}&view=public`],
    ['an earlier sensitive URL parameter', 'test-matrix-credential', value => `/next?session=1&token=${value}#top`],
    ['percent encoding', 'test/matrix+credential', value => `/next?token=${encodeURIComponent(value)}&view=public`],
    ['a Bearer header inside quotes', 'test-matrix-credential', value => `API_TOKEN="Bearer ${value}"`],
    ['a Basic header inside quotes', 'test-matrix-credential', value => `API_TOKEN="Authorization: Basic ${value}";`],
  ])('masks bare copies of a credential assigned with %s in every DOM position', async (_, value, assign) => {
    const text = assign(value);
    const readable: string[] = [];
    for (const [position, markup] of positions) {
      const files = await filesWithCopy(markup(text, text.indexOf('test') + 7), value);
      if (files.length) readable.push(`${position}: ${files.join(', ')}`);
    }
    expect(readable).toEqual([]);
  });

  it.each<[string, (value: string) => string]>([
    ['the whole value', value => `<i data-access-key="${value}">Public</i>`],
    ['a header', value => `<i data-private-key="Basic ${value}">Public</i>`],
    ['an encoded value', value => `<i data-access-key="${value.replaceAll('-', '%2D')}">Public</i>`],
    ['a value in a cut-off control', value => `<style><input data-access-key="${value.replaceAll('-', '&#45;')}"</style>`],
  ])('masks bare copies of %s in an attribute whose name only contains key', async (_, markup) => {
    const value = 'test-attribute-credential';
    expect(await filesWithCopy(markup(value), value)).toEqual([]);
  });

  it.each<[string, (value: string) => string]>([
    ['password in a style element', value => `<style><input type="password" value="${value}"</style>`],
    ['password in a noscript element', value => `<noscript><input type="password" value="${value}"</noscript>`],
    ['one-time code in a style element', value => `<style><input name="otp" value="${value}"</style>`],
  ])('masks bare copies of a cut-off %s', async (_, markup) => {
    const value = 'test-cut-off-value';
    expect(await filesWithCopy(markup(value), value)).toEqual([]);
  });

  it('masks bare copies of a quoted value that contains an unescaped ampersand', async () => {
    const value = 'test&credential';
    expect(await filesWithCopy(`<p>TOKEN="${value}";</p>`, value)).toEqual([]);
  });

  const inlineState = (count: number, slash: string) => `<script>window.__SESSION__=${JSON.stringify(
    Array.from({ length: count }, (_, id) => ({
      id, slug: `item-${id}`, url: `https://cdn.example/p%2F${id}.png`, at: '2026-01-01T00:00:00+00:00',
    })),
  ).replaceAll('/', slash)}</script>`;
  it.each<[string, number, () => string]>([
    ['inline JSON with escaped slashes', 208, () => inlineState(2000, '\\/')],
    ['inline JSON', 407, () => inlineState(4000, '/')],
    ['2,000 image addresses', 1676, () => Array.from({ length: 2000 }, (_, index) => {
      const query = [['X-Amz-Security-Token', 'test%2Fpage%2B'.repeat(55) + index], ['X-Amz-Signature', index]];
      return `<img src="https://b.example/i${index}.png?${query.map(pair => pair.join('=')).join('&amp;')}">`;
    }).join('')],
  ])('captures a page with %s of %i KiB and masks its credentials', async (_, size, markup) => {
    const html = markup();
    expect(Math.round(html.length / 1024)).toBe(size);
    const value = 'test-large-page-value';
    expect(await filesWithCopy(`${html}<p>Bearer ${value}</p>`, value)).toEqual([]);
    const { domPath } = store.getCheckpointPaths('run_example', 'form');
    expect(await readCheckpointJson(root, domPath)).not.toMatch(/item-1|test%2Fpage/);
  });

  it.each([1000, 4000])('records a paragraph of %i joined Bearer prefixes in linear size', async count => {
    const text = 'Bearerabc'.repeat(count);
    const edges = new Set(Array.from({ length: count }, (_, index) => [index * 9, index * 9 + 6]).flat());
    const spans: SnapshotCredentialSpan[] = [];
    snapshotTextRedactions(text, [], edges, { ranges: spans });
    expect(spans.reduce((sum, { start, end }) => sum + end - start, 0)).toBeLessThan(2 * text.length);

    // The last value is split over nodes, and one in the middle is followed by another prefix.
    const [middle, last] = ['test-mid', 'test-end'];
    const split = (value: string) => `Bearer<!---->${value.slice(0, 5)}<b>${value.slice(5)}</b>`;
    const markup = `<p>${'Bearer<!---->abc<!---->'.repeat(count)}${split(middle)}${split(last)}</p>`;
    expect(await filesWithCopy(markup, middle)).toEqual([]);
    expect(await filesWithCopy(markup, last)).toEqual([]);
  });

  it('masks a decoded copy of a percent-encoded URL credential', async () => {
    const value = 'test/markup+credential';
    await capture({
      domSnapshot: async () => `<a href="/next?token=${encodeURIComponent(value)}&amp;view=public">Public</a><p>${value}</p>`,
      layoutSnapshot: async () => recordCheckpointMetadataRedactions({ elements: [{ text: value }] }, 0),
    });
    const { domPath, layoutPath } = store.getCheckpointPaths('run_example', 'form');
    expect(await readCheckpointJson(root, domPath)).toBe('<a href="/next?token=[REDACTED]">Public</a><p>[REDACTED]</p>');
    expect(await readCheckpointJson(root, layoutPath)).toEqual({ elements: [{ text: '[REDACTED]' }] });
  });

  it('keeps labels and counts that equal a short assigned value in markup', async () => {
    const labels = ['home', '42', '7', 'Public'];
    await capture({
      domSnapshot: async () => '<a href="/?key=home&amp;session=42" data-state="tokens=7">Public</a>'
        + labels.map(label => `<p>${label}</p>`).join(''),
      layoutSnapshot: async () => recordCheckpointMetadataRedactions({ elements: labels.map(text => ({ text })) }, 0),
    });
    const { domPath, layoutPath } = store.getCheckpointPaths('run_example', 'form');
    expect(await readCheckpointJson(root, domPath)).toBe(
      '<a href="/?key=[REDACTED]" data-state="tokens=[REDACTED]">Public</a><p>home</p><p>42</p><p>7</p><p>Public</p>',
    );
    expect(await readCheckpointJson(root, layoutPath)).toEqual({ elements: labels.map(text => ({ text })) });
  });

  it.each([
    ['one attribute', '<a href="/?', '">Public</a>', (index: number) => `token=test${index}&amp;`],
    ['many attributes', '', '<p>Public</p>', (index: number) => `<a href="/?token=test-${index}">x</a>`],
    ['one comment', '<!-- ', ' --><p>Public</p>', (index: number) => `TOKEN=test-${index} `],
  ])('records 1 MiB of assignments in %s in under 3 s of CPU time', async (_, before, after, unit) => {
    const count = Math.ceil(1024 * 1024 / unit(1_000_000).length);
    const html = before + Array.from({ length: count }, (__, index) => unit(1_000_000 + index)).join('') + after;
    const start = process.cpuUsage();
    await capture({
      domSnapshot: async () => html,
      accessibilitySnapshot: async () => '- paragraph: Public', layoutSnapshot: async () => ({ elements: [] }),
    });
    expectCpuTimeBelow(start, 3_000);
  });

  it('masks percent-encoded copies of a sampled value in URLs', async () => {
    const value = 'test pass/w\u00f6rd&100%\u{1f511}';
    const path = `/reset/${encodeURIComponent(value)}/next`;
    const query = `?${new URLSearchParams({ view: 'public', note: value })}#50%25-%ff`;
    const expected = '/reset/[REDACTED]/next?view=public&note=[REDACTED]#50%25-%ff';
    await capture({
      url: () => `http://127.0.0.1${path}${query}`,
      domSnapshot: async () => `<a href="${(path + query).replaceAll('&', '&amp;')}">Public</a>`,
      accessibilitySnapshot: async () => new CapturedCheckpointAccessibility(`- link "Public":\n  - /url: ${path}${query}`, [value], 0),
      layoutSnapshot: async () => recordCheckpointMetadataRedactions({ url: `http://127.0.0.1${path}${query}` }, 0),
    });
    const { domPath, axPath, layoutPath, manifestPath } = store.getCheckpointPaths('run_example', 'form');
    expect(await readCheckpointJson(root, domPath)).toBe(`<a href="${expected.replace('&', '&amp;')}">Public</a>`);
    expect(await readCheckpointJson(root, axPath)).toEqual({ snapshot: `- link "Public":\n  - /url: "${expected}"` });
    expect(await readCheckpointJson(root, layoutPath)).toEqual({ url: `http://127.0.0.1${expected}` });
    expect((await readCheckpointJson<CheckpointManifest>(root, manifestPath)).url).toBe(`http://127.0.0.1${expected}`);
  });

  it.each([['escapes', '%41'], ['invalid escapes', '%ff'], ['plus signs', 'a+']])(
    'scans 1 MiB of URL %s in under 500 ms of CPU time', (_, unit) => {
      const value = 'test spaced value';
      const redact = createCheckpointValueRedactor(new Set([value]));
      const text = unit.repeat(Math.ceil(1024 * 1024 / unit.length));
      const start = process.cpuUsage();
      const result = redact(`${text}/${encodeURIComponent(value)}`, false);
      expectCpuTimeBelow(start, 500);
      expect(result).toEqual({ value: `${text}/[REDACTED]`, redactionCount: 1 });
    },
  );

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

  it.each<[string, string, string]>([
    ['numeric', 'test-&#115;ecret', 'test-secret'],
    ['hexadecimal', 'test-&#x73;ecret', 'test-secret'],
    ['named', 'test&amp;secret', 'test&secret'],
    ['two code point', 'test-&NotEqualTilde;-secret', 'test-\u2242\u0338-secret'],
    ['astral', 'test-&#x1F600;-secret', 'test-\u{1F600}-secret'],
  ])('reads a page with a %s character reference', (_, encoded, value) => {
    // The second page is longer than the tokenizer's input buffer.
    for (const before of ['', 'Public &amp; text '.repeat(8_000)]) {
      const { result, redact } = scanCheckpointHtml(
        `<p>${before}${encoded} Bearer ${bearer}</p><input type=password value="${encoded}"><p>Public</p>`,
      );
      expect(result.value).toBe(`<p>${before}${encoded} Bearer [REDACTED]</p><input type=password value="[REDACTED]"><p>Public</p>`);
      expect(redact(value).value).toBe('[REDACTED]');
    }
  });

  it('reads a page that ends inside a tag', () => {
    const { result, redact } = scanCheckpointHtml(`<title><input type=password value="${password}`);
    expect(result.value).toBe('<title><input[REDACTED]');
    expect(redact(password).value).toBe('[REDACTED]');
    expect(scanCheckpointHtml(`<noscript>TOKEN=<${password}`).result.value).toBe('<noscript>TOKEN=[REDACTED]');
  });

  const savedDom = async (html: string, fieldValues: string[] = []) => {
    await capture({
      domSnapshot: async () => html,
      accessibilitySnapshot: async () => new CapturedCheckpointAccessibility('- paragraph: Public', fieldValues, 0),
    });
    return readCheckpointJson(root, store.getCheckpointPaths('run_example', 'form').domPath);
  };

  it.each([
    ['<!', 'page', (html: string) => html],
    ['<!', 'srcdoc', (html: string) => `<iframe srcdoc="${html}"></iframe>`],
    ['</', 'page', (html: string) => html],
    ['</', 'srcdoc', (html: string) => `<iframe srcdoc="${html}"></iframe>`],
  ])('masks every value around %s and an astral character in a %s', async (opening, _, wrap) => {
    const page = (value: string) => wrap(`<p>Bearer ${value}${opening}\u{1F600}${value}>${value}</p>`);
    expect(await savedDom(page(bearer))).toBe(page('[REDACTED]'));
  });

  it.each([
    ['begins', 'written', '&test-long-secret', (value: string) => value],
    ['begins', 'encoded', '&test-long-secret', escapeHtml],
    ['ends', 'written', 'test-long-secret&test', (value: string) => value],
    ['ends', 'encoded', 'test-long-secret&test', escapeHtml],
  ])('masks both forms of a value that %s with an ampersand and a name, %s in its field', async (_, _form, value, encode) => {
    const page = (field: string, raw: string, encoded: string) =>
      `<input type="password" value="${field}"><p title="${raw}">${raw}</p><p title="${encoded}">${encoded}</p><p>Public</p>`;
    expect(await savedDom(page(encode(value), value, escapeHtml(value)), [value]))
      .toBe(page('[REDACTED]', '[REDACTED]', '[REDACTED]'));
  });

  it.each([
    ['page', (html: string) => html],
    ['srcdoc', (html: string) => `<iframe srcdoc="${escapeHtml(html)}"></iframe>`],
  ])('masks a quoted value after two equals signs and an astral attribute name in a %s', async (_, wrap) => {
    const html = wrap(`<p \u{1F600}=="Bearer ${bearer}">Public</p>`);
    const dom = await savedDom(html);
    expect(dom).not.toContain(bearer);
    expect(dom).toBe(html.replace(bearer, '[REDACTED]'));
  });

  it('refuses a page with one equals sign after an astral attribute name', () => {
    expect(() => scanCheckpointHtml('<p \u{1F600}="Public">Public</p>')).toThrow('Invalid checkpoint HTML attribute span');
  });

  it('masks a value with the ampersand and name after it', async () => {
    expect(await savedDom('<p>token=test-secret&te</p><p>Bearer pass</p><p>test-secret&tepass z</p>'))
      .toBe('<p>token=[REDACTED]</p><p>Bearer [REDACTED]</p><p>[REDACTED] z</p>');
  });

  it('accepts a page with two low surrogates in a row', () => {
    const html = '<p>\uDC00\uDC00</p>';
    expect(scanCheckpointHtml(html).result).toEqual({ value: html, redactionCount: 0 });
  });
});
