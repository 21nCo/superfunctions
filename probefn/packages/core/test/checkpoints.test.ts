import { createFixtureRepository } from '../../../test/repository.js';
import { checkpointDomVectors } from '../../../test/checkpoint-dom-vectors.js';
import { expectCheckpointFilesAbsent, expectLinearCpuTime, readCheckpointJson } from '../../../test/checkpoints.js';
import { scanCheckpointHtml } from '../../../test/checkpoint-redaction.js';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { CheckpointManifest } from '@probefn/contracts';
import { isProbefnError } from '@probefn/contracts/errors';
import { ArtifactStore } from '@probefn/storage';

import { compileEscapedCheckpointPattern } from '../src/checkpoint-long-pattern.js';
import { createCheckpointValueRedactor } from '../src/checkpoint-redaction.js';
import {
  CapturedCheckpointAccessibility, createCheckpoint, recordCheckpointMetadataRedactions,
  type CheckpointCaptureSource,
} from '../src/checkpoints.js';
import { captureEventDeltaBaseline, diffEventDeltaSummary } from '../src/deltas.js';

const projectRoot = await createFixtureRepository();
// Unfinished fallback markup that must not change how the following controls are tokenized.
const noscriptBreakouts = [
  ['an unclosed textarea', '<textarea>'], ['an unclosed comment', '<!--'], ['an unclosed script', '<script>'],
  ['unclosed plaintext', '<plaintext>'], ['an end tag inside an attribute', '<img alt="'],
] as const;
const textElements = ['script', 'style', 'xmp', 'iframe', 'noembed', 'noframes', 'plaintext', 'title', 'textarea'];
// Text-node prefixes that a serialized child control can sit inside.
const wrappedControls = [
  ['a comment', '<!--<input type="password" value="', '">-->', '<!--<input type="password" value="', 1],
  ['another tag\'s attribute', '<b title="<input type="password" value="', '">">', '<b title="<input type="password" value="', 1],
  ['an input value', '<input value="<input type="password" value="', '">">',
    '<input[REDACTED]<input type="password" value="', 2],
] as const;
const titleCandidateCopies = Math.ceil(1024 * 1024 / 17);
const srcdocCandidateCopies = Math.ceil(1024 * 1024 / 26);
const tempDirectories: string[] = [];
// The leading backslash expands to two code units, placing the critical
// split at the last code unit of the first escaped chunk.
const escapedBoundaryValue = '\\' + 'a'.repeat(1022) + 'z' + 'y'.repeat(70_000);

function escapedBoundaryMismatch(escaped: string, size = 1024 * 1024): string {
  return escaped.slice(0, 32) + 'zq'.repeat(size / 2);
}

afterEach(async () => {
  await Promise.all(
    tempDirectories.splice(0).map((directory) =>
      rm(path.resolve(projectRoot, '.artifacts-tests', path.basename(directory)), {
        recursive: true,
        force: true,
      }),
    ),
  );
});

describe('checkpoints', () => {
  it('captures all required checkpoint artifacts and commits the manifest last', async () => {
    const artifactStore = await createArtifactStore();
    await artifactStore.writeArtifact(
      `${artifactStore.getArtifactRoot()}/runs/run_healthy/browser.trace.zip`,
      Buffer.from('trace'),
    );
    const result = await createCheckpoint({
      repoRoot: projectRoot,
      artifactStore,
      sessionId: 'sess_healthy',
      runId: 'run_healthy',
      browser: 'chromium',
      name: 'landing',
      delta: {
        newConsoleErrors: 0,
        newPageErrors: 0,
        newNetworkFailures: 0,
      },
      includeStyles: true,
      includeTrace: true,
      tracePath: `${artifactStore.getArtifactRoot()}/runs/run_healthy/browser.trace.zip`,
      source: {
        url: () => 'http://127.0.0.1:4173/',
        viewportSize: () => ({ width: 1440, height: 900 }),
        screenshot: async () => Buffer.from('png'),
        domSnapshot: async () => ({ html: '<main>hello</main>' }),
        accessibilitySnapshot: async () => ({ snapshot: '- main "Healthy Fixture"' }),
        layoutSnapshot: async () => ({ elements: [{ elementId: 'el_save_button', role: 'button' }] }),
        stylesSnapshot: async () => ({ body: { color: 'rgb(0, 0, 0)' } }),
      },
      now: () => '2026-04-15T12:43:55Z',
    });

    expect(result).toMatchObject({
      checkpointId: 'chk_landing',
      artifacts: [
        `${artifactStore.getArtifactRoot()}/runs/run_healthy/checkpoints/landing/screenshot.png`,
        `${artifactStore.getArtifactRoot()}/runs/run_healthy/checkpoints/landing/dom.json`,
        `${artifactStore.getArtifactRoot()}/runs/run_healthy/checkpoints/landing/ax.json`,
        `${artifactStore.getArtifactRoot()}/runs/run_healthy/checkpoints/landing/layout.json`,
        `${artifactStore.getArtifactRoot()}/runs/run_healthy/checkpoints/landing/styles.json`,
        `${artifactStore.getArtifactRoot()}/runs/run_healthy/browser.trace.zip`,
      ],
      newConsoleErrors: 0,
      newPageErrors: 0,
      newNetworkFailures: 0,
    });

    const manifestContents = JSON.parse(
      await readFile(
        path.resolve(
          projectRoot,
          artifactStore.getArtifactRoot(),
          'runs/run_healthy/checkpoints/landing/checkpoint.json',
        ),
        'utf8',
      ),
    );
    expect(manifestContents.artifacts).toHaveLength(6);
    expect(manifestContents.browser).toBe('chromium');
  });

  it('reserves retained element IDs before assigning replacements in layout and styles', async () => {
    const value = 'test-copied-form-value';
    const snapshot = () => recordCheckpointMetadataRedactions({
      elements: [
        { elementId: 'el_derived', selectorHints: { id: value } },
        { toJSON: () => ({ elementId: 'el_[REDACTED]_1' }) },
      ],
    }, 0);
    const { capture, paths } = captureRedactedCheckpoint(await createArtifactStore(), {
      domSnapshot: async () => `<input type="password" value="${value}">`,
      accessibilitySnapshot: async () => new CapturedCheckpointAccessibility('', [], 0),
      layoutSnapshot: async () => snapshot(),
      stylesSnapshot: async () => snapshot(),
    });

    await capture;
    const manifest = await readCheckpointJson<CheckpointManifest>(projectRoot, paths.manifestPath);
    for (const kind of ['layout', 'styles'] as const) {
      const artifact = manifest.artifacts.find(entry => entry.kind === kind);
      const contents = await readFile(path.resolve(projectRoot, artifact!.path), 'utf8');
      expect(JSON.parse(contents).elements).toEqual([
        { elementId: 'el_[REDACTED]_2', selectorHints: { id: '[REDACTED]' } },
        { elementId: 'el_[REDACTED]_1' },
      ]);
      expect(artifact).toMatchObject({
        redactionCount: 2,
        redactionVersion: 1,
        sha256: createHash('sha256').update(contents).digest('hex'),
      });
    }
  });

  it('binds every snapshot digest and count to the original redacted write', async () => {
    const store = await createArtifactStore();
    const write = store.writeArtifact.bind(store);
    const originalDigests = new Map<string, string>();
    const digest = (bytes: string | Uint8Array) => createHash('sha256').update(bytes).digest('hex');
    vi.spyOn(store, 'writeArtifact').mockImplementation(async (file, contents) => {
      const result = await write(file, contents);
      if (typeof contents === 'string') {
        originalDigests.set(file, digest(contents));
        await writeFile(path.resolve(projectRoot, file), '{}');
      }
      return result;
    });
    const { capture } = captureRedactedCheckpoint(store, {
      domSnapshot: async () => '<p>Résumé TOKEN=test-digest-value</p>',
      accessibilitySnapshot: async () => '- paragraph: Résumé TOKEN=test-digest-value',
      layoutSnapshot: async () => ({ elements: [], text: 'Résumé TOKEN=test-digest-value' }),
      stylesSnapshot: async () => ({ elements: [], text: 'Résumé TOKEN=test-digest-value' }),
    });
    const { manifestPath } = await capture;
    const manifest = await readCheckpointJson<CheckpointManifest>(projectRoot, manifestPath);
    expect(manifest.redactionCount).toBe(4);
    for (const entry of manifest.artifacts.filter(artifact => artifact.kind !== 'screenshot')) {
      expect(entry.redactionVersion).toBe(1);
      expect(entry.redactionCount).toBe(1);
      expect(entry.sha256).toBe(originalDigests.get(entry.path));
    }
  });

  it.each([
    ['<p>TOKEN=', 'x', '</p><p>Public</p>'],
    ['<p>TOKEN=<b>', 'test-before-public', '</b></p><p>Public</p>'],
    ['<p>TOKEN=<noscript><b>', 'test-fallback-value', '</b></noscript></p><p>Public</p>'],
    ['<p>TOKEN=', '11', '</p><ol><li>11</li><li>Step 11 of 30</li></ol>'],
    ['<p>Bearer ', 'a', '</p><p>Pick a plan</p>'],
    ['<div><p>TOKEN=</p><p>', 'test-next-element', '</p><p>Public</p></div>'],
    ['<button>Ship<span>Bearer</span><i>', 'V8', '</i><span>Public</span></button>'],
  ])('uses the same credential scope for source edits and propagation in %s', (before, payload, after) => {
    const { result, credentials } = scanCheckpointHtml(before + payload + after);
    expect(result).toEqual({
      value: before + '[REDACTED]' + after, redactionCount: 1,
    });
    expect(credentials).toEqual([{ prefix: before.includes('TOKEN=') ? 'TOKEN=' : 'Bearer', payload, fragments: [] }]);
  });

  it('propagates form values and preserves short text credentials outside their context', () => {
    const { redact } = scanCheckpointHtml('<p>Bearer a</p><p>TOKEN=11</p><p>Bearer to<b>ken</b></p>'
      + '<p>Bearer <b>ab</b><i>cd more</i></p><p>TOKEN=button</p>'
      + '<style><textarea name=otp>test-style-otp</textarea></style>');
    for (const [text, expected] of [
      ['Pick a plan', 'Pick a plan'],
      ['Step 11 of 30', 'Step 11 of 30'],
      ['Refresh token', 'Refresh token'],
      ['BuildBearer\u00a0 a', 'BuildBearer\u00a0 [REDACTED]'],
      ['BuildBearer to ken', 'BuildBearer [REDACTED]'],
      ['BuildTOKEN=11', 'BuildTOKEN=[REDACTED]'],
      [' TOKEN ', ' TOKEN '],
      ['\t11 ', '[REDACTED]'],
      ['ken', '[REDACTED]'],
      ['Notes to', 'Notes [REDACTED]'],
      ['Notes onto', 'Notes onto'],
      ['Notes to file', 'Notes to file'],
      ['\t c\u200bd\u00a0 more ', '\t [REDACTED]\u00a0 more '],
      ['cdrom', 'cdrom'],
      ['Notes cd more', 'Notes cd more'],
      ['cd more to', '[REDACTED] more [REDACTED]'],
      ['[REDACTED] cd', '[REDACTED] cd'],
      ['Code test-style-otp is ready', 'Code [REDACTED] is ready'],
    ] as const) expect(redact(text).value).toBe(expected);
  });

  it.each([
    ['plain text', 'hello world', 'hello world', 0],
    ['text after an html tag', '<html>abc</html>', '<html>abc</html>', 0],
    ['text-first iframe', `<iframe srcdoc='Hello <input type=password value=test-embedded>'></iframe>`,
      `<iframe srcdoc='Hello <input type=password value=[REDACTED]>'></iframe>`, 1],
    ['credentials equal to snapshot keys',
      '<p>TOKEN=elements</p><input type=password value=viewport><p>TOKEN=snapshot</p>',
      '<p>TOKEN=[REDACTED]</p><input type=password value=[REDACTED]><p>TOKEN=[REDACTED]</p>', 3],
    ['noscript fallback controls and text',
      '<noscript><form><input type=hidden name=authenticity_token value="test-noscript-csrf">\n'
      + '<input type=password value="test-noscript-password"><textarea name=otp>000001</textarea>\n'
      + '<p>Fallback &amp; TOKEN=test-noscript-assignment</p></form></noscript><p>Public</p>',
      '<noscript><form><input type=hidden name=authenticity_token value="[REDACTED]">\n'
      + '<input type=password value="[REDACTED]"><textarea name=otp>[REDACTED]</textarea>\n'
      + '<p>Fallback &amp; TOKEN=[REDACTED]</p></form></noscript><p>Public</p>', 4],
    ...([
      ['assignment value in fallback', '<p>TOKEN=<noscript>', '</noscript></p>'],
      ['Bearer value in fallback', '<p>Bearer <noscript>', '</noscript></p>'],
      ['assignment prefix in fallback', '<p><noscript>TOKEN=</noscript>', '</p>'],
    ] as const).map(([label, before, after]) => [
      label, before + 'test-split-fallback' + after, before + '[REDACTED]' + after, 1,
    ] as const),
    ['entity in fallback value', '<p>TOKEN=<noscript><b>test-split&#45;fallback</b></noscript></p>',
      '<p>TOKEN=<noscript><b>[REDACTED]</b></noscript></p>', 1],
    ['public text inside and outside fallback', '<p>Public <noscript><b>Go</b></noscript> text</p>',
      '<p>Public <noscript><b>Go</b></noscript> text</p>', 0],
    ...noscriptBreakouts.flatMap(([shape, fallback]) => {
      const html = `<noscript>${fallback}</noscript>"&gt;<input type="password" value="test-after-fallback">`
        + '<input type="hidden" name="csrf" value="test-after-fallback-csrf"><p>Public</p>';
      const expected = html.replace(/test-after-fallback(?:-csrf)?/g, '[REDACTED]');
      return [[`fallback with ${shape}`, html, expected, 2], [`unbound AX after fallback with ${shape}`, html, undefined, 0]] as const;
    }),
    ['fallback control cut off by its end tag',
      '<noscript><input type=password value="test-cut-fallback</noscript><p>Public</p>',
      '<noscript><input[REDACTED]</noscript><p>Public</p>', 1],
    ...textElements.flatMap(tag => {
      const before = `<${tag}>Public <input type=password value="`;
      const after = `"></${tag}><p>Still public</p>`;
      const html = before + 'test-text-element-password' + after;
      return [
        [`serialized control inside ${tag}`, html, before + '[REDACTED]' + after, 1],
        [`unbound AX with control inside ${tag}`, html, undefined, 0],
        [`plain ${tag} text`, `<${tag}>Public &amp; ordinary text</${tag}>`,
          `<${tag}>Public &amp; ordinary text</${tag}>`, 0],
      ] as const;
    }),
    ...['style', 'title', 'noscript'].flatMap(tag => wrappedControls.flatMap(([shape, before, after, masked, count]) => {
      const html = `<${tag}>${before}test-wrapped-control${after}</${tag}><p>Public</p>`;
      return [
        [`control inside ${shape} in ${tag}`, html, `<${tag}>${masked}[REDACTED]${after}</${tag}><p>Public</p>`, count],
        [`unbound AX with a control inside ${shape} in ${tag}`, html, undefined, 0],
      ] as const;
    })),
    ...[
      ['script', '<script>' + 'x="<script>";'.repeat(17) + '</script>'],
      ['style', '<style>' + '<style>'.repeat(17) + '</style>'],
      ['textarea', '<script>' + 'x="<textarea>";'.repeat(17) + '</script>'],
      ['noscript and title', '<noscript><script>' + '<title>'.repeat(17) + '</noscript>'],
    ].map(([shape, html]) => [`17 nested ${shape} openers`, html + '<p>Public</p>', html + '<p>Public</p>', 0] as const),
    ['entity-encoded srcdoc inside style',
      '<style><iframe srcdoc="&lt;p&gt;TOKEN&amp;#61;test-srcdoc&lt;/p&gt;"></iframe></style>',
      '<style><iframe srcdoc="&lt;p&gt;TOKEN&amp;#61;[REDACTED]&lt;/p&gt;"></iframe></style>', 1],
    ...['style', 'title', 'script', 'noscript'].flatMap(tag => ([
      ['an input child', '<input>test-textarea-tail</textarea>'],
      ['an iframe child', '<iframe></iframe>test-textarea-tail</textarea>'],
      ['a cut-off body', '<input>test-cut-textarea'],
    ] as const).map(([shape, body]) => [
      `ambiguous textarea with ${shape} in ${tag}`,
      `<${tag}><textarea name="otp">${body}</${tag}><p>Public</p>`, undefined, 0,
    ] as const)),
    ...([
      ['nested textarea in style', '<style><textarea name="otp"><textarea>example</textarea>test-style-tail</textarea></style>'],
      ['early textarea end inside iframe in style', '<style><textarea name="otp"><iframe></textarea></iframe>test-frame-tail</textarea></style>'],
      ['early style end inside iframe', '<style><textarea name="otp"><iframe></style></iframe>test-wrapper-tail</textarea></style>'],
      ['early textarea end inside a comment', '<textarea name="otp"><!--</textarea>-->test-comment-tail</textarea>'],
      ['nested textarea', '<textarea name="otp"><textarea>example</textarea>test-nested-tail</textarea>'],
      ...['_x', ':x', 'é'].map(tag => [
        `an element named ${tag}`, `<textarea name="otp"><${tag}></${tag}>test-child-tail</textarea>`,
      ] as const),
      ['early textarea end inside a processing instruction',
        '<textarea name="otp"><?x </textarea>?>test-instruction-tail</textarea>'],
      ['a literal child opener', '<textarea name=otp>1<x</textarea>'],
      ['input child', '<textarea name=otp>Public <input type=password value=test-inner-password></textarea><p>Public</p>'],
      ['HTML integration point in SVG and MathML',
        '<math><annotation-xml><svg><foreignObject><textarea name=otp>test-otp-value <b>still the value</b></textarea></foreignObject></svg></annotation-xml></math>'],
    ] as const).map(([label, html]) => [`ambiguous textarea with ${label}`, html, undefined, 0] as const),
    ...([
      ['empty sensitive script template', `<script>const template = '<textarea name="otp"></textarea>';</script>`],
      ['non-sensitive textarea template', '<textarea><b>x</b></textarea>'],
    ] as const).map(([label, html]) => [label, html, html, 0] as const),
    ['escaped closing tag in a sensitive textarea', '<textarea name="otp">test-a&lt;/textarea&gt;</textarea>',
      '<textarea name="otp">[REDACTED]</textarea>', 1],
    ['escaped closing tag in a sensitive textarea inside title',
      '<title><textarea name="otp">test-a&lt;/textarea&gt;</TEXTAREA></title>',
      '<title><textarea name="otp">[REDACTED]</TEXTAREA></title>', 1],
    ['cut-off plain body in a sensitive textarea', '<style><textarea name="otp">test-cut-textarea</style>',
      '<style><textarea name="otp">[REDACTED]</style>', 1],
    ...([
      ['EJS template', '<script type="text/template"><textarea name="token">', '<%= token %>', '</textarea></script>'],
      ['comparison after a cut-off textarea template', '<script>const field = \'<textarea name="otp">', "'; if (1 < 2) {}", '</script>'],
      ['less-than-or-equal in a textarea', '<textarea name="otp">', '1 <= 2', '</textarea>'],
      ['template delimiter in a textarea', '<textarea name="otp">', '<% example %>', '</textarea>'],
    ] as const).map(([label, before, body, after]) => [
      label, before + body + after, before + '[REDACTED]' + after, 1,
    ] as const),
    ...([
      ['iframe document', '', '&lt;p&gt;Public&lt;/p&gt;'],
      ['style fragment in an iframe document', '&lt;style&gt;', '&lt;/style&gt;'],
      ['noscript fallback in an iframe document', '&lt;noscript&gt;', '&lt;/noscript&gt;'],
    ] as const).map(([label, open, close]) => {
      const before = `<iframe srcdoc="${open}&lt;textarea name=otp&gt;`;
      const after = `&lt;/textarea&gt;${close}"></iframe><p>After</p>`;
      return [`textarea source in ${label}`, before + '1&lt;x' + after, before + '[REDACTED]' + after, 1] as const;
    }),
    ...([
      ['an entity-encoded srcdoc in script', `<script>var s = '<iframe srcdoc="&lt;p title=&quot;example">';</script>`,
        `<script>var s = '<iframe srcdoc="&lt;p[REDACTED]">';</script>`],
      ['a literal srcdoc in style', '<style><iframe srcdoc="<b title=x"></iframe></style>',
        '<style><iframe srcdoc="<b[REDACTED]"></iframe></style>'],
      ['a concatenated srcdoc in script', `<script>h='<iframe srcdoc="<b title=' + t + '">';</script>`,
        `<script>h='<iframe srcdoc="<b[REDACTED]">';</script>`],
    ] as const).map(([shape, html, expected]) => [
      `${shape} ending inside a tag`, html + '<p>Public</p>', expected + '<p>Public</p>', 1,
    ] as const),
    ['a double-escaped script end tag',
      '<script><!--<script></script><div title="public\n</script><p>Public</p>',
      '<script><!--<script></script><div title="public\n</script><p>Public</p>', 0],
    ['a legacy document.write script',
      `<script><!--\ndocument.write('<script src="a.js"></script>');\n//--></script><input type=password value=test-docwrite>`,
      `<script><!--\ndocument.write('<script src="a.js"></script>');\n//--></script><input type=password value=[REDACTED]>`, 1],
    ['literal password after serialized plaintext',
      '<plaintext>Public</body></plaintext><input type=password value=test-after-plaintext>',
      '<plaintext>Public</body></plaintext><input type=password value=[REDACTED]>', 1],
    ['hidden field inside title',
      '<title>Public <input type=hidden name=csrf value=test-title-csrf></title>',
      '<title>Public <input type=hidden name=csrf value=[REDACTED]></title>', 1],
    ['unbound AX with hidden field inside title',
      '<title><input type=hidden name=csrf value=test-title-csrf></title>', undefined, 0],
    ['credential text in style',
      '<style>/* TOKEN=test-style-text */</style>', '<style>/* TOKEN=[REDACTED] */</style>', 1],
    ['escaped text in textarea', '<textarea>&lt;input type=password value=example&gt;</textarea>',
      '<textarea>&lt;input type=password value=example&gt;</textarea>', 0],
    ['malformed text fragment with a clipped control',
      '<style>p{}<input type=password value="test-clipped-style</style><p>Public</p>',
      '<style>p{}<input[REDACTED]</style><p>Public</p>', 1],
    ['decoded assignment', '<p title="&#65; TOKEN=<test-fixture>">Public&nbsp;TOKEN=a&gt;b &amp; more</p>',
      '<p title="&#65; TOKEN=[REDACTED]">Public&nbsp;TOKEN=[REDACTED] &amp; more</p>', 2],
    ['assignment with trailing text after quotes',
      '<p title="TOKEN=\'\'test-attribute-tail">TOKEN=&#34;&#34;test-text-tail TOKEN="test spaced value"tail</p>',
      '<p title="TOKEN=[REDACTED]">TOKEN=[REDACTED] TOKEN=[REDACTED]</p>', 3],
    ...checkpointDomVectors,
    ['script text and foreign content',
      '<script>const sample = "hello";</script><svg><foreignObject><textarea name=otp>7</textarea></foreignObject></svg>',
      '<script>const sample = "hello";</script><svg><foreignObject><textarea name=otp>[REDACTED]</textarea></foreignObject></svg>', 1],
    ['assignments separated by CDATA whitespace', '<svg><![CDATA[TOKEN=test-first ]]><![CDATA[TOKEN=test-second]]></svg>',
      '<svg><![CDATA[TOKEN=[REDACTED] ]]><![CDATA[TOKEN=[REDACTED]]]></svg>', 2],
    ['nested title at a foreign integration point',
      '<svg><title><title>Public</title><textarea name=otp>7</textarea></title></svg>',
      '<svg><title><title>Public</title><textarea name=otp>[REDACTED]</textarea></title></svg>', 1],
    ...[['mglyph', 'title'], ['malignmark', 'style']].map(([element, wrapper]) => {
      const start = `<math><mtext><${element}><${wrapper}><annotation-xml><svg><foreignObject><input type=password value=`;
      const end = `></foreignObject></svg></annotation-xml></${wrapper}></${element}></mtext></math>`;
      return [`MathML integration exception ${element}`, `${start}test-field${end}`, `${start}[REDACTED]${end}`, 1] as const;
    }),
    ['HTML encoding on MathML annotation XML',
      '<math><annotation-xml encoding="Application/XHTML+XML"><style><input type=password value=public-example></style><input type=password value=test-field></annotation-xml></math>',
      '<math><annotation-xml encoding="Application/XHTML+XML"><style><input type=password value=[REDACTED]></style><input type=password value=[REDACTED]></annotation-xml></math>', 2],
    ['font breakout from SVG',
      '<svg><g><font><title><input type=password value=test-field></title></font><font face=serif><title><input type=password value=public-example></title></font></g></svg>',
      '<svg><g><font><title><input type=password value=[REDACTED]></title></font><font face=serif><title><input type=password value=[REDACTED]></title></font></g></svg>', 2],
    ['foreign end-tag breakout',
      '<svg><g></br><title><input type=password value=public-example></title><input type=password value=test-field></g></svg>',
      '<svg><g></br><title><input type=password value=[REDACTED]></title><input type=password value=[REDACTED]></g></svg>', 2],
    ['CDATA at an SVG integration point',
      '<svg><title><![CDATA[TOKEN=test-cdata]]></title></svg>',
      '<svg><title><![CDATA[TOKEN=[REDACTED]]]></title></svg>', 1],
    ['sensitive character data in a foreign textarea',
      '<svg><textarea name=otp><![CDATA[test-first]]><text>test-second</text>test-third</textarea><text>Public</text></svg>',
      '<svg><textarea name=otp><![CDATA[[REDACTED]]]><text>[REDACTED]</text>[REDACTED]</textarea><text>Public</text></svg>', 3],
    ['breakout within a sensitive foreign textarea',
      '<svg><textarea name=otp>test-first</br>test-second<textarea>test-nested</textarea>test-third</textarea><p>Public</p></svg>',
      '<svg><textarea name=otp>[REDACTED]</br>[REDACTED]<textarea>[REDACTED]</textarea>[REDACTED]</textarea><p>Public</p></svg>', 4],
    ['unterminated tag', '<input type=password value="test-truncated"', undefined, 0],
    ['unterminated tag after attribute', '<input type=password value="test-truncated" na', undefined, 0],
    ['misnested HTML inside SVG', '<svg><foreignObject><div></foreignObject><input type=password value=test-ambiguous></svg>', undefined, 0],
    ['unbound sensitive control', '<input type=password value=test-unbound>', undefined, 0],
  ] as const)('validates and redacts written DOM for %s', async (label, html, expected, domCount) => {
    const artifactStore = await createArtifactStore();
    const writeArtifact = vi.spyOn(artifactStore, 'writeArtifact');
    const { capture, paths } = captureRedactedCheckpoint(artifactStore, {
      domSnapshot: async () => ({ html }),
      accessibilitySnapshot: async () => label.startsWith('unbound') ? {
        snapshot: '- textbox: test-unbound',
      } : new CapturedCheckpointAccessibility(
        `- link "TOKEN=test-child-link":\n  - text: DB_PASSWORD=ab>test-tail\n  - text: "TOKEN=''test-ax-tail"`,
        ['test-live-checkpoint-value'], 0,
      ),
      layoutSnapshot: async () => recordCheckpointMetadataRedactions({
        label: 'test-live-checkpoint-value', elements: [], viewport: { width: 10, height: 10 },
      }, 0),
      stylesSnapshot: async () => recordCheckpointMetadataRedactions({ description: 'test-live-checkpoint-value' }, 0),
    });
    if (expected === undefined) {
      await expect(capture).rejects.toMatchObject({
        code: 'E_CHECKPOINT_CAPTURE_FAILED', retryable: true,
        ...(label.startsWith('ambiguous textarea') && {
          cause: { message: 'Checkpoint HTML has an ambiguous sensitive textarea body' },
        }),
      });
      expect(writeArtifact).not.toHaveBeenCalled();
      await expectCheckpointFilesAbsent(projectRoot, paths);
      return;
    }

    await capture;
    expect(await readCheckpointJson(projectRoot, paths.domPath)).toEqual({ html: expected });
    expect(await readCheckpointJson(projectRoot, paths.axPath)).toEqual({
      snapshot: '- link "TOKEN=[REDACTED]":\n  - text: "DB_PASSWORD=[REDACTED]"\n  - text: "TOKEN=[REDACTED]"',
    });
    expect(await readCheckpointJson(projectRoot, paths.layoutPath)).toEqual({
      label: '[REDACTED]', elements: [], viewport: { width: 10, height: 10 },
    });
    expect(await readCheckpointJson(projectRoot, paths.stylesPath)).toEqual({ description: '[REDACTED]' });
    const manifest = await readCheckpointJson<CheckpointManifest>(projectRoot, paths.manifestPath);
    expect(manifest.artifacts.find(artifact => artifact.kind === 'dom')?.redactionCount).toBe(domCount);
    expect(manifest.redactionCount).toBe(domCount + 5);
  });

  it.each([
    ['large attribute', '<div data-token="', size => 'a'.repeat(size), '"></div>'],
    ['deep nesting', '', size => '<div>'.repeat(Math.ceil(size / 5)), '<input type=password value=test-deep>'],
    ['inline tags', '<p>TOKEN=', size => '<wbr>'.repeat(Math.ceil(size / 5)), 'test-split</p>'],
    ['fragmented text', '', size => '<b>p</b> '.repeat(Math.ceil(size / 9)), '<p>TOKEN=<div>test-split</div></p>'],
    ['adjacent short spans', '', size => '<b>p</b>'.repeat(Math.ceil(size / 8)), '<i>Bearer<code>test-split</code></i>'],
    ['many attributes', '<div',
      size => Array.from({ length: Math.ceil(85000 * size / (1024 * 1024)) }, (_, i) => ` data-${i}="1"`).join(''),
      ' data-token="test-many">'],
    ['inert script tags', '<script>', size => '<input value=x>'.repeat(Math.ceil(size / 15)),
      '</script><input type=password value=test-script>'],
    ['plain style text', '<style>', size => 'div{color:red}'.repeat(Math.ceil(size / 14)),
      '</style><input type=password value=test-style>'],
    ['15 nested text element openers', '<script>' + 'x="<script>";'.repeat(15), size => 'a<b;'.repeat(size / 4),
      '</script><input type=password value=test-openers>'],
    ['inputs in style comments', '<style>', size => '<!--<input value=x>'.repeat(Math.ceil(size / 19)),
      '</style><input type=password value=test-comments>'],
    ['input openers in attribute text', '<style>', size => '<b title="<input '.repeat(Math.ceil(size / 17)),
      '</style><input type=password value=test-titles>',
      '<b title="' + '<input[REDACTED]'.repeat(titleCandidateCopies), titleCandidateCopies],
    ['cut-off srcdoc openers in script', '<script>', size => '<iframe srcdoc="<b title='.repeat(Math.ceil(size / 17)),
      '</script><input type=password value=test-openers>', '<iframe[REDACTED]'.repeat(titleCandidateCopies),
      titleCandidateCopies],
    ['srcdoc ending inside a tag in script', '<script>', size => '<iframe srcdoc="<b title=">'.repeat(Math.ceil(size / 26)),
      '</script><input type=password value=test-srcdocs>', '<iframe srcdoc="<b[REDACTED]">'.repeat(srcdocCandidateCopies),
      srcdocCandidateCopies],
  ] as Array<[string, string, (size: number) => string, string, string?, number?]>)('redacts adversarial HTML with %s in linear CPU time', async (
    shape, prefix, payload, suffix, maskedPayload = shape === 'large attribute' ? '[REDACTED]' : payload(1024 * 1024), payloadCount = 0,
  ) => {
    const html = prefix + payload(1024 * 1024) + suffix;
    const { result, redact } = scanCheckpointHtml(html);
    if (shape === 'adjacent short spans') expect(redact('Bearer test-split').value).toBe('Bearer [REDACTED]');
    // The tokenizer adds an attribute value character by character, so one long value costs more memory work.
    await expectLinearCpuTime(size => {
      const sized = prefix + payload(size) + suffix;
      return () => scanCheckpointHtml(sized).redact('Bearer test-split');
    }, shape === 'large attribute' ? 5 : undefined);
    const maskedSuffix = suffix.replace(/test-\w+/, '[REDACTED]');
    expect(result).toEqual({
      value: prefix + maskedPayload + maskedSuffix,
      redactionCount: payloadCount + Number(shape === 'large attribute') + Number(maskedSuffix !== suffix),
    });
  });

  it('rejects 1 MiB of repeated sensitive textarea openers in linear CPU time', async () => {
    const opener = '<textarea name=otp>';
    await expectLinearCpuTime(size => {
      const html = '<style>' + opener.repeat(Math.ceil(size / opener.length)) + '</style>';
      return () => expect(() => scanCheckpointHtml(html)).toThrow('Checkpoint HTML has an ambiguous sensitive textarea body');
    });
  });

  it('redacts 1 MiB of dense credential prefixes in linear CPU time', async () => {
    const sourceSegment = 'Bearer a TOKEN=11 ';
    const destinationSegment = 'BuildBearer a BuildTOKEN=11 ';
    const sourceCopies = Math.ceil(1024 * 1024 / sourceSegment.length);
    const destinationCopies = Math.ceil(1024 * 1024 / destinationSegment.length);
    const { result, redact } = scanCheckpointHtml(sourceSegment.repeat(sourceCopies));
    const destination = redact(destinationSegment.repeat(destinationCopies));
    await expectLinearCpuTime(size => {
      const source = sourceSegment.repeat(Math.ceil(size / sourceSegment.length));
      const copy = destinationSegment.repeat(Math.ceil(size / destinationSegment.length));
      return () => scanCheckpointHtml(source).redact(copy);
    });
    expect(result).toEqual({
      value: 'Bearer [REDACTED] TOKEN=[REDACTED] '.repeat(sourceCopies), redactionCount: sourceCopies * 2,
    });
    expect(destination).toEqual({
      value: 'BuildBearer [REDACTED] BuildTOKEN=[REDACTED] '.repeat(destinationCopies),
      redactionCount: destinationCopies * 2,
    });
  });

  it('redacts overlapping form values over 1 MiB in linear CPU time', async () => {
    const repeated = 'a'.repeat(1024 * 1024);
    const overlapping = 'a'.repeat(64);
    const redact = createCheckpointValueRedactor(new Set([`${overlapping}b`, 'a']));
    expect(redact(`${repeated}b`)).toEqual({
      value: `${repeated.slice(64)}[REDACTED]`, redactionCount: 1,
    });
    await expectLinearCpuTime(size => {
      const text = `${'a'.repeat(size)}b`;
      return () => createCheckpointValueRedactor(new Set([`${overlapping}b`, 'a']))(text);
    });
  });

  it('finds an escaped value after 1 MiB of chunk boundary mismatches', async () => {
    const escaped = JSON.stringify(escapedBoundaryValue).slice(1, -1);
    const prefix = escapedBoundaryMismatch(escaped);
    const text = prefix + escaped;
    const matches: Array<{ start: number; end: number }> = [];
    compileEscapedCheckpointPattern(escapedBoundaryValue)!(text, 0, text.length, matches);
    await expectLinearCpuTime(size => {
      const sized = escapedBoundaryMismatch(escaped, size) + escaped;
      return () => compileEscapedCheckpointPattern(escapedBoundaryValue)!(sized, 0, sized.length, []);
    }, undefined, 500);
    expect(matches).toEqual([{ start: prefix.length, end: text.length }]);
  });

  it.each<[string, string, ((escaped: string, size: number) => string)?]>([
    ['a 1 MiB backslash-heavy form value', 'a\\'],
    ['a 1 MiB plain letters form value', 'ab'],
    ['a 1 MiB control characters form value', '\u0001'],
    ['a 1 MiB mixed escapes form value', '\u0001\u001f"\\\t'],
    ['1 MiB of escaped chunk boundary mismatches', escapedBoundaryValue, escapedBoundaryMismatch],
  ])('writes redacted checkpoints with %s in linear CPU time', async (_, unit, mismatchPrefix) => {
    const input = '<input name="otp" value="';
    const suffix = '"><p>Public</p>';
    const prepare = (size: number) => {
      const value = mismatchPrefix ? unit : unit.repeat(Math.ceil(size / unit.length)).slice(0, size);
      const attribute = value.replace(/"/g, '&quot;');
      const escaped = JSON.stringify(value).slice(1, -1);
      const prefix = 'Before ' + (mismatchPrefix?.(escaped, size) ?? '');
      const capture = (store: ArtifactStore) => captureRedactedCheckpoint(store, {
        domSnapshot: async () => ({ html: input + attribute + suffix }),
        accessibilitySnapshot: async () => new CapturedCheckpointAccessibility(
          `- textbox "otp": ${value}\n- paragraph: Public`, [value], 0,
        ),
        layoutSnapshot: async () => recordCheckpointMetadataRedactions({ text: `${prefix}${escaped} Public` }, 0),
      });
      return { prefix, capture };
    };
    const { prefix, capture: captureWhole } = prepare(1024 * 1024);
    const artifactStore = await createArtifactStore();
    const writeArtifact = artifactStore.writeArtifact.bind(artifactStore);
    globalThis.gc?.();
    const before = process.memoryUsage();
    let bytesAtFirstWrite = 0;
    vi.spyOn(artifactStore, 'writeArtifact').mockImplementationOnce((...args) => {
      const usage = process.memoryUsage();
      bytesAtFirstWrite = usage.heapUsed - before.heapUsed + usage.arrayBuffers - before.arrayBuffers;
      return writeArtifact(...args);
    });
    const { capture, paths } = captureWhole(artifactStore);
    await capture;
    expect(bytesAtFirstWrite).toBeLessThan(128 * 1024 * 1024);
    expect(await readCheckpointJson(projectRoot, paths.domPath)).toEqual({ html: input + '[REDACTED]' + suffix });
    expect(await readCheckpointJson(projectRoot, paths.axPath)).toEqual({
      snapshot: '- textbox "otp": "[REDACTED]"\n- paragraph: Public',
    });
    expect(await readCheckpointJson(projectRoot, paths.layoutPath)).toEqual({ text: `${prefix}[REDACTED] Public` });
    const manifest = await readCheckpointJson<CheckpointManifest>(projectRoot, paths.manifestPath);
    expect(manifest.artifacts.map(({ kind, redactionCount }) => [kind, redactionCount])).toEqual([
      ['screenshot', undefined], ['dom', 1], ['ax', 1], ['layout', 1],
    ]);
    expect(manifest.redactionCount).toBe(3);
    // The value of the mismatch row has a fixed length, so most of its work does not grow with the text.
    await expectLinearCpuTime(size => {
      const { capture: captureSized } = prepare(size);
      return async () => captureSized(await createArtifactStore()).capture;
    }, mismatchPrefix ? 1 : undefined, mismatchPrefix ? 500 : undefined);
  });

  it.each([1, 4])('preserves cap errors and removes partial artifacts for a %i-byte checkpoint allowance', async artifactCapBytes => {
    const artifactStore=await createArtifactStore();
    await expect(createCheckpoint({
      repoRoot:projectRoot,artifactStore,sessionId:'limited',runId:'limited',browser:'chromium',name:'limited',artifactCapBytes,
      delta:{newConsoleErrors:0,newPageErrors:0,newNetworkFailures:0},
      source:{url:()=> 'http://127.0.0.1/',viewportSize:()=>({width:10,height:10}),screenshot:async()=>Buffer.from('png'),domSnapshot:async()=>({html:'large payload'}),accessibilitySnapshot:async()=>'',layoutSnapshot:async()=>({})},
    })).rejects.toMatchObject({code:'E_STORAGE_CAP_EXCEEDED'});
    const paths=artifactStore.getCheckpointPaths('limited','limited');
    await expect(readFile(path.resolve(projectRoot,paths.manifestPath))).rejects.toMatchObject({code:'ENOENT'});
    await expect(readFile(path.resolve(projectRoot,paths.screenshotPath))).rejects.toMatchObject({code:'ENOENT'});
    // A command-level allowance does not lower the persisted run cap or strand cleanup.
    await artifactStore.writeArtifact(`${artifactStore.getArtifactRoot()}/runs/limited/after.txt`,'still writable');
  });

  it('fails atomically when a required artifact cannot be captured', async () => {
    const artifactStore = await createArtifactStore();

    try {
      await createCheckpoint({
        repoRoot: projectRoot,
        artifactStore,
        sessionId: 'sess_crash',
        runId: 'run_crash',
        browser: 'chromium',
        name: 'after-crash',
        delta: {
          newConsoleErrors: 0,
          newPageErrors: 0,
          newNetworkFailures: 0,
        },
        source: {
          url: () => 'http://127.0.0.1:4173/',
          viewportSize: () => ({ width: 1440, height: 900 }),
          screenshot: async () => Buffer.from('png'),
          domSnapshot: async () => ({ html: '<main>hello</main>' }),
          accessibilitySnapshot: async () => {
            throw new Error('boom');
          },
          layoutSnapshot: async () => ({ elements: [] }),
        },
      });
      throw new Error('Expected checkpoint capture to fail.');
    } catch (error) {
      expect(isProbefnError(error)).toBe(true);
      expect(error).toMatchObject({
        code: 'E_CHECKPOINT_CAPTURE_FAILED',
        message: 'Required checkpoint artifacts could not be captured.',
      });

      await expect(
        readFile(
          path.resolve(
            projectRoot,
            artifactStore.getArtifactRoot(),
            'runs/run_crash/checkpoints/after-crash/checkpoint.json',
          ),
          'utf8',
        ),
      ).rejects.toThrow();
    }
  });

  it('computes explicit delta summaries from append-only event sinks', async () => {
    const artifactStore = await createArtifactStore();
    const consoleSink = artifactStore.createEventSink('run_delta', 'console', 'events');
    const pageErrorSink = artifactStore.createEventSink('run_delta', 'page-errors', 'events');
    const networkSink = artifactStore.createEventSink('run_delta', 'network', 'events');

    const before = await captureEventDeltaBaseline(projectRoot, {
      consoleSinkPath: consoleSink.getCurrentRelativePath(),
      pageErrorSinkPath: pageErrorSink.getCurrentRelativePath(),
      networkSinkPath: networkSink.getCurrentRelativePath(),
    });

    await consoleSink.append({
      ts: '2026-04-15T12:43:55Z',
      source: 'browser',
      type: 'console',
      level: 'error',
      text: 'boom',
      pageUrl: 'http://127.0.0.1:4176/',
    });
    await networkSink.append({
      ts: '2026-04-15T12:43:56Z',
      source: 'browser',
      type: 'response-failure',
      status: 500,
      statusText: 'Internal Server Error',
      url: 'http://127.0.0.1:4176/api/fail',
      method: 'GET',
      resourceType: 'fetch',
      pageUrl: 'http://127.0.0.1:4176/',
    });
    await networkSink.append({
      ts: '2026-04-15T12:43:57Z',
      source: 'browser',
      type: 'network-capture-partial',
      reason: 'chromium-child-target',
    });

    const after = await captureEventDeltaBaseline(projectRoot, {
      consoleSinkPath: consoleSink.getCurrentRelativePath(),
      pageErrorSinkPath: pageErrorSink.getCurrentRelativePath(),
      networkSinkPath: networkSink.getCurrentRelativePath(),
    });

    expect(diffEventDeltaSummary(before, after)).toEqual({
      newConsoleErrors: 1,
      newPageErrors: 0,
      newNetworkFailures: 1,
    });
  });

  it('counts legacy network rows even when a payload is null', async () => {
    const artifactStore = await createArtifactStore();
    const networkSinkPath = artifactStore.createEventSink('run_legacy', 'network', 'events').getCurrentRelativePath();
    await artifactStore.writeArtifact(networkSinkPath, 'null\n{"type":"network-request"}\n{"type":"request-failed"}\n');
    await expect(captureEventDeltaBaseline(projectRoot, { networkSinkPath })).resolves.toMatchObject({ networkFailures: 2 });
  });
});

async function createArtifactStore(): Promise<ArtifactStore> {
  const directory = await mkdtemp(path.join(projectRoot, 'probefn-core-'));
  tempDirectories.push(directory);
  return new ArtifactStore({
    repoRoot: projectRoot,
    artifactRoot: `.artifacts-tests/${path.basename(directory)}`,
  });
}

function captureRedactedCheckpoint(
  artifactStore: ArtifactStore,
  snapshots: Pick<CheckpointCaptureSource, 'domSnapshot' | 'accessibilitySnapshot' | 'layoutSnapshot' | 'stylesSnapshot'>,
) {
  const runId = 'test-run';
  const name = 'redacted-checkpoint';
  const capture = createCheckpoint({
    repoRoot: projectRoot, artifactStore, sessionId: 'test-session', runId, name,
    browser: 'chromium', includeStyles: Boolean(snapshots.stylesSnapshot),
    delta: { newConsoleErrors: 0, newPageErrors: 0, newNetworkFailures: 0 },
    source: {
      url: () => 'about:blank',
      viewportSize: () => ({ width: 10, height: 10 }),
      screenshot: async () => Buffer.from('png'),
      ...snapshots,
    },
  });
  return { capture, paths: artifactStore.getCheckpointPaths(runId, name) };
}
