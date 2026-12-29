import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { chromium } from 'playwright';
import { describe, expect, it, vi } from 'vitest';

import type { CheckpointManifest } from '@probefn/contracts';
import { createCheckpoint, type CreatedCheckpoint } from '@probefn/core';
import { ArtifactStore } from '@probefn/storage';

import { createFixtureRepository } from '../../../test/repository.js';
import { expectCheckpointFilesAbsent, readCheckpointJson } from '../../../test/checkpoints.js';
import { createPageCheckpointSource } from '../src/checkpoint-source.js';

const projectRoot = await createFixtureRepository();

function snapshotArtifacts({ artifacts }: CheckpointManifest) {
  return (['dom', 'ax', 'layout', 'styles'] as const).map(kind => {
    const artifact = artifacts.find(entry => entry.kind === kind);
    expect(artifact?.redactionCount, `${kind} redaction count`).toBeTypeOf('number');
    return artifact!;
  });
}

describe('browser checkpoint source', () => {
  it.each(['default', 'ai'] as const)('writes redacted Chromium snapshots with %s ARIA output', async mode => {
    const artifactStore = new ArtifactStore({ repoRoot: projectRoot, artifactRoot: `.evidence-${mode}` });
    const captureOptions = {
      repoRoot: projectRoot, artifactStore, sessionId: 'sess_healthy', runId: 'run_healthy',
      browser: 'chromium', includeStyles: true,
      delta: { newConsoleErrors: 0, newPageErrors: 0, newNetworkFailures: 0 },
    } as const;
    await artifactStore.writeArtifact(
      `${artifactStore.getArtifactRoot()}/runs/run_healthy/browser.trace.zip`,
      Buffer.from('trace'),
    );
    const fields: ReadonlyArray<readonly [tag: string, value: string]> = [
      ['input type="password"', 'test-password-field'],
      ['input name="user-PASSWD"', 'test-passwd-field'],
      ['input id="access-token"', 'test-token-field'],
      ['textarea name="client-secret"', 'Test_Secret.Field'],
      ['input name="otp-field"', 'test-otp-field'],
      ['input autocomplete="one-time-code"', 'test-code-field'],
      ['input autocomplete="cc-number"', 'test-card-field'],
      ['input autocomplete="cc-csc"', 'test-csc-field'],
      ['input id="client-api-key"', 'test-api-key-field'],
      ['input id="client-apikey"', 'test-apikey-field'],
      ...['csrf', '_csrf', 'csrf_token', '_token', 'authenticity_token'].map(name =>
        [`input type="hidden" name="${name}"`, `test-hidden-${name}`] as const),
    ];
    const textPatterns: ReadonlyArray<readonly [key: string, value: string, separator: string]> = [
      ['Bearer', 'test-bearer-value', ' '],
      ['Bearer', 'test-encoded-bearer', '&nbsp;'],
      ...['API_KEY', 'TOKEN', 'MY_SECRET', 'DB_PASSWORD', 'COOKIE', 'APP_SESSION'].map(name =>
        [name, `test-assignment-${name}`, '='] as const),
      ...['sk_live_', 'sk_test_', 'ghp_', 'xoxb-'].map(prefix => ['', `${prefix}ExampleProbeFixture`, ''] as const),
    ];
    const orderText = 'Order 42 shipped on 2024-04-12; abcdef and AZ7B are public';
    const longValue = '"quoted" \\ backslash ' + 'a'.repeat(1000) + ' end';
    const svgValue = 'test-svg-url-token';
    const foreignTextareaValue = 'test-foreign-textarea-value';
    const systemValue = 'test-doctype-token';
    const attributeValue = 'test-attribute credential';
    const frameValue = 'test-embedded-password';
    const transientValue = 'test-transient-value';
    const layoutOnlyValue = 'Test_Layout.Only';
    const selectorValue = 'test-layout-selector-value';
    const imageValue = 'test-image-input-value';
    const shadowValue = 'test-shadow-value';
    const fallbackValue = 'test-noscript-csrf';
    const fallbackMarkup = `<noscript><form><input type="hidden" name="authenticity_token" value="${fallbackValue}"></form></noscript>`;
    const afterFallbackValue = 'test-after-fallback-password';
    // With scripting enabled, the attribute's </noscript> closes the fallback.
    const fallbackBreakout = `<noscript><img alt="</noscript>"><input type="password" value="${afterFallbackValue}">`;
    // A wrapped control sits between '<!--' and '-->' text nodes, so its
    // serialization reads like a comment inside the style element.
    const serializedControls = ([
      ['style', ''], ['title', ''], ['textarea', ''], ['plaintext', ''], ['style', 'wrapped-'],
    ] as const).map(([tag, variant]) => ({ tag, value: `test-serialized-${variant}${tag}-value`, wrapped: Boolean(variant) }));
    const splitCredentials = [
      ['<div>Build<span>Bearer ', 'test-split-build', '</span></div>'],
      ['<p>TOKEN=<b>', 'test-split-assignment', '</b></p>'],
      ['<button>Run<span>Bearer ', 'test-split-button', '</span></button>'],
      ['<button>Ship<span>Bearer</span><i>', 'V8', '</i></button>'],
      ['<div>KEY=<b>', 'Z7', '</b></div>'],
      ['<table><tbody><tr><td>Auth</td><td>Bearer</td><td>', 'test-cell-value', '</td></tr></tbody></table>'],
      ['<div><span>Bearer</span> <span>', 'test-two-span', '</span></div>'],
      ['<a href="/"> <span>Bearer</span><i>', 'W8', '</i></a>'],
      ['<table><tbody><tr><td>Auth</td><td>Bearer <code>', 'test-cell-with-code', '</code></td></tr></tbody></table>'],
      ['<dl><dt>Header</dt><dd>Bearer<b> ', 'test-definition-with-bold', '</b></dd></dl>'],
      ['<div><span>Label</span><span>Bearer</span> <span>', 'test-span-with-space', '</span></div>'],
      ['<p>TOKEN=<code>', 'test-inline-code', '</code></p>'],
      ['<p>TOKEN=', 'elements', '</p>'],
      ['<input type="password" value="', 'viewport', '">'],
    ] as const;
    const publicRows = [
      ['<p>TOKEN=', 'x', '</p><p>Public notice</p>', 'Public notice', 'el_public_notice_generic', '- paragraph: Public notice'],
      ['<p>TOKEN=<b>', 'test-before-public', '</b></p><p>Public</p>', 'Public', 'el_public_generic', '- paragraph: Public'],
      ['<p>TOKEN=', '11', '</p><ol><li>11</li><li>Step 11 of 30</li></ol>', 'Step 11 of 30',
        'el_step_11_of_30_generic', '- listitem: Step 11 of 30'],
      ['<p>Bearer ', 'a', '</p><p>Pick a plan</p>', 'Pick a plan', 'el_pick_a_plan_generic', '- paragraph: Pick a plan'],
      ['<p>Send the Bearer ', 'token', ' in the header.</p><button>Refresh token</button>', 'Refresh token',
        'el_refresh_token_button', '- button "Refresh token"'],
      ['<p>TOKEN=', 'button', '</p><button>Checkout</button>', 'Checkout', 'el_checkout_button', '- button "Checkout"'],
    ] as const;
    const boundaryVectors = [...splitCredentials, ...publicRows.map(([before, value, after]) => [before, value, after] as const)];
    const fragmentTags = ['i', 'button'] as const;
    const boundaryStart = '<!-- begin boundary vectors -->';
    const boundaryEnd = '<!-- end boundary vectors -->';
    const scriptTemplates = [
      ['<script type="text/template"><textarea name="token">', '<%= token %>', '</textarea></script>'],
      ['<script>const field = \'<textarea name="otp">', "'; if (1 < 2) {}", '</script>'],
    ] as const;
    const html = [
      `<!DOCTYPE html SYSTEM "TOKEN=${systemValue}">`,
      '<body style="color: rgb(4, 2, 0)">',
      ...scriptTemplates.map(parts => parts.join('')),
      ...fields.map(([tag, value]) => tag.startsWith('textarea')
        ? `<${tag}>${value}</textarea>`
        : `<${tag} value="${value}">`),
      ...textPatterns.map(([key, value, separator]) => `<p>${key}${separator}${value}</p>`),
      `<p>${orderText}</p><div data-token="${attributeValue}" data-status="ready"></div>`,
      `<iframe srcdoc='<input type="password" value="${frameValue}">'></iframe>`,
      `<iframe srcdoc='<textarea name=otp>1<x</textarea><p>Public</p>'></iframe>`,
      `<iframe id="transient" srcdoc='<textarea name="otp">test-detached-frame</textarea>'></iframe>`,
      fallbackMarkup,
      fallbackBreakout,
      `<svg><a xlink:href="/x?API_TOKEN=${svgValue}"><text>SVG link</text></a><textarea name="otp">${foreignTextareaValue}</textarea></svg>`,
      '<div>Build<textarea name="otp">7</textarea>ready</div>',
      '<label>Send code by email<input type="radio" name="otp_method" value="email"></label>',
      '<label>Send code by sms<input type="radio" name="otp_method" value="sms"></label>',
      '<h1>Stable heading</h1><input type="button" name="otp-button" value="Go">',
      ...['4', '2', 'x', '1', '-', 'ref', '2024', 'abcd'].map(value =>
        `<input autocomplete="one-time-code" data-testid="sensitive-${value === '1' ? 'same-label' : 'field'}" aria-label="${value}" value="${value}">`),
      '<input type="checkbox" name="secret-toggle">',
      '<input aria-label="1" name="ordinary" data-testid="public-same-label" value="public-field"><input id="runtime-otp">',
      '<textarea id="escaped-textarea" name="otp">test-escaped&lt;/textarea&gt;</textarea>',
      '<input id="selector-otp" autocomplete="one-time-code" aria-label="Selector fixture">',
      '<label>6<input value="6" name="label-otp" data-testid="label-fixture"></label>',
      '<input title="8" value="8" name="title-otp" data-testid="title-fixture">',
      '<input aria-label="9" value="9" name="id-otp">',
      '<input name="otp-role" role="unsupported textbox" aria-label="Fallback role" value="0000">',
      `<input type="image" name="apikey" alt="Image submit" value="${imageValue}">`,
      '<input type="image" name="otp-image" alt="Short image" value="3">',
      '<div><input name="otp-generic" role="generic" value="K5"></div>',
      '<div id="shadow-fixture"></div>',
      boundaryStart,
      ...boundaryVectors.map(parts => parts.join('')),
      ...fragmentTags.map(tag => `<p>Bearer <b>ab</b><${tag}>cd more</${tag}></p>`),
      boundaryEnd,
    ].join('\n');

    const browser = await chromium.launch();
    let result: CreatedCheckpoint;
    try {
      const page = await browser.newPage({ javaScriptEnabled: true });
      await page.setContent(html);
      await page.evaluate(controls => {
        for (const { tag, value, wrapped } of controls) {
          const wrapper = document.createElement(tag);
          wrapper.textContent = `Public ${tag} fixture${wrapped ? '<!--' : ''}`;
          const control = document.createElement('input');
          control.type = tag === 'title' ? 'hidden' : 'password';
          if (tag === 'title') control.name = 'csrf';
          control.defaultValue = value;
          document.body.append(wrapper);
          // DOM insertion can create children and siblings that input parsing
          // would interpret as part of the text element.
          (tag === 'plaintext' ? document.body : wrapper).append(control);
          if (wrapped) wrapper.append('-->');
        }
      }, serializedControls);
      await page.locator('#runtime-otp').fill('test-before-and-after');
      await page.frameLocator('#transient').locator('textarea').waitFor();
      await page.locator('#shadow-fixture').evaluate((host, value) => {
        const shadow = host.attachShadow({ mode: 'open' });
        const input = document.createElement('input');
        input.name = 'otp';
        input.setAttribute('aria-label', 'Shadow input');
        input.value = value;
        shadow.append(input);
      }, shadowValue);
      const source = createPageCheckpointSource(page, {
        ariaMode: mode, includeStyles: true, screenshot: async () => Buffer.from('png'),
      });
      const { accessibilitySnapshot } = source;
      result = await createCheckpoint({
        ...captureOptions,
        name: 'landing',
        includeTrace: true,
        tracePath: `${artifactStore.getArtifactRoot()}/runs/run_healthy/browser.trace.zip`,
        source: {
          ...source,
          accessibilitySnapshot: async () => {
            const runtime = page.locator('#runtime-otp');
            await runtime.evaluate((element, value) => { (element as HTMLInputElement).value = value; },
              longValue + transientValue);
            try {
              return await accessibilitySnapshot();
            } finally {
              await runtime.evaluate((element, value) => {
                (element as HTMLInputElement).value = value;
                element.setAttribute('aria-label', value);
              }, layoutOnlyValue);
              await page.locator('#selector-otp').evaluate((element: HTMLInputElement, value) => {
                element.value = value;
                element.id = value;
                element.dataset.testid = value;
              }, selectorValue);
            }
          },
        },
        now: () => '2026-04-15T12:43:55Z',
      });
      expect(await page.locator('#runtime-otp').inputValue()).toBe(layoutOnlyValue);

      const writeArtifact = vi.spyOn(artifactStore, 'writeArtifact');
      for (const parent of ['style', 'body'] as const) {
        await page.setContent('');
        await page.evaluate(parentTag => {
          const outer = document.createElement('textarea');
          outer.name = 'otp';
          outer.append(parentTag === 'style' ? document.createElement('textarea') : document.createComment('</textarea>'));
          outer.append('test-textarea-after-child');
          const container = parentTag === 'style' ? document.createElement('style') : document.body;
          container.append(outer);
          if (parentTag === 'style') document.body.append(container);
        }, parent);
        const name = `ambiguous-${parent}`;
        await expect(createCheckpoint({ ...captureOptions, name, source })).rejects.toMatchObject({
          code: 'E_CHECKPOINT_CAPTURE_FAILED',
          cause: { message: 'Checkpoint HTML has an ambiguous sensitive textarea body' },
        });
        expect(writeArtifact).not.toHaveBeenCalled();
        await expectCheckpointFilesAbsent(projectRoot, artifactStore.getCheckpointPaths(captureOptions.runId, name));
      }
    } finally {
      await browser.close();
    }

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

    const manifest = await readCheckpointJson<CheckpointManifest>(projectRoot, result.manifestPath);
    expect(manifest.artifacts).toHaveLength(6);
    expect(manifest.browser).toBe('chromium');
    let substitutions = 0;
    for (const artifact of snapshotArtifacts(manifest)) {
      const bytes = await readFile(path.resolve(projectRoot, artifact.path));
      const contents = bytes.toString();
      expect(artifact.sha256).toBe(createHash('sha256').update(bytes).digest('hex'));
      const forbiddenValues = [
        ...[...fields, ...textPatterns].map(([, value]) => value),
        'backslash', 'a'.repeat(20), svgValue, systemValue, 'test-detached-frame', 'Build7ready',
        'test_secret_field', attributeValue, frameValue, transientValue, imageValue, shadowValue, 'K5',
        layoutOnlyValue, 'test_layout_only', selectorValue, 'test_layout_selector_value', foreignTextareaValue,
        ...splitCredentials.flatMap(([, value]) => value.includes('-') ? [value, value.replace(/-/g, '_')] : []),
        'test-before-public', 'test-escaped', fallbackValue, afterFallbackValue,
        ...serializedControls.map(({ value }) => value),
      ];
      for (const value of forbiddenValues) expect(contents).not.toContain(value);
      expect(contents).not.toMatch(/\b(?:V8|Z7|W8)\b/);
      expect(contents).not.toContain('BearerV8');
      expect(contents).not.toContain('BearerW8');
      expect(contents).not.toContain('el_z7_');
      expect(contents).toContain(orderText);
      expect(artifact.redactionCount).toBe(contents.split('[REDACTED]').length - 1);
      const data = JSON.parse(contents);
      if (artifact.kind === 'dom') {
        expect(data.html).toContain('<label>[REDACTED]<input value="[REDACTED]" name="label-otp" data-testid="label-fixture"></label>');
        expect(data.html).toContain('<input title="[REDACTED]" value="[REDACTED]" name="title-otp" data-testid="title-fixture">');
        expect(data.html).toContain('<input aria-label="1" name="ordinary" data-testid="public-same-label" value="public-field">');
        expect(data.html).toContain(fallbackMarkup.replace(fallbackValue, '[REDACTED]'));
        expect(data.html).toContain('<noscript><img alt="</noscript>"&gt;<input type="password" value="[REDACTED]">');
        for (const { tag, wrapped } of serializedControls) {
          const control = tag === 'title' ? 'type="hidden" name="csrf"' : 'type="password"';
          const masked = `<input ${control} value="[REDACTED]">`;
          const end = `</${tag}>`;
          expect(data.html).toContain(wrapped ? `<${tag}>Public ${tag} fixture<!--${masked}-->${end}`
            : `<${tag}>Public ${tag} fixture` + (tag === 'plaintext' ? end + masked : masked + end));
        }
        expect(data.html).toContain('data-token="[REDACTED]" data-status="ready"');
        expect(data.html).toContain('srcdoc="&lt;input type=&quot;password&quot; value=&quot;[REDACTED]&quot;&gt;"');
        expect(data.html).toContain('srcdoc="&lt;textarea name=otp&gt;[REDACTED]&lt;/textarea&gt;&lt;p&gt;Public&lt;/p&gt;"');
        expect(data.html).toContain('<textarea name="otp">[REDACTED]</textarea></svg>');
        expect(data.html).toContain('<textarea id="escaped-textarea" name="otp">[REDACTED]</textarea>');
        for (const [before, , after] of scriptTemplates) expect(data.html).toContain(before + '[REDACTED]' + after);
        const boundaryHtml = data.html.split(boundaryStart)[1]?.split(boundaryEnd)[0]?.trim();
        expect(boundaryHtml).toBe([
          ...boundaryVectors.map(([before, , after]) => before + '[REDACTED]' + after),
          ...fragmentTags.map(tag => `<p>Bearer <b>[REDACTED]</b><${tag}>[REDACTED] more</${tag}></p>`),
        ].join('\n'));
      }
      if (artifact.kind === 'ax') {
        expect(data.snapshot).not.toMatch(/:\s*["']?(?:[42x1-]|ref|2024|abcd)["']?$/m);
        expect(data.snapshot).toMatch(/textbox "1"(?: \[ref=[^\]]+\])?: public-field/);
        for (const [role, label] of [
          ['textbox', 'Fallback role'], ['textbox', 'Shadow input'],
          ['button', 'Image submit'], ['button', 'Short image'],
        ]) {
          expect(data.snapshot).toMatch(new RegExp(`${role} "${label}"(?: \\[[^\\]]+\\])*: "\\[REDACTED\\]"`));
        }
        expect(data.snapshot).toContain('Send code by email');
        expect(data.snapshot).toContain('Send code by sms');
        expect(data.snapshot).toContain('[level=1]');
        expect(data.snapshot).toContain('RunBearer [REDACTED]');
        expect(data.snapshot).toContain('BuildBearer [REDACTED]');
        expect(data.snapshot).toMatch(/ShipBearer ?\[REDACTED\]/);
        expect(data.snapshot).toMatch(/link "Bearer ?\[REDACTED\]"/);
        const ariaRows = data.snapshot.split('\n').map((row: string) => row.trim().replace(/ \[ref=[^\]]+\]/g, ''));
        for (const [, , , , , row] of publicRows) expect(ariaRows).toContain(row);
        expect(ariaRows).toContain('- paragraph: "Bearer [REDACTED] more"');
        expect(ariaRows).toContain('- button "[REDACTED] more"');
        expect(data.snapshot).not.toContain('cd more');
        if (mode === 'ai') expect(data.snapshot).toMatch(/\[ref=e\d+\]/);
        expect(data.snapshot).not.toContain('button "Go"');
        expect(data.snapshot).not.toContain('textbox "ref"');
      }
      if (artifact.kind === 'layout') {
        const ids = data.elements.map((element: { elementId: string }) => element.elementId);
        expect(ids).toContain('el_runtime_otp_textbox');
        expect(ids).not.toContain('el_9_textbox');
        expect(ids).toContain('el_redacted_textbox');
        expect(new Set(ids).size).toBe(ids.length);
        expect(data.elements).toEqual(expect.arrayContaining([
          expect.objectContaining({ selectorHints: { role: 'textbox', testId: 'sensitive-same-label', name: '[REDACTED]' } }),
          expect.objectContaining({ selectorHints: { role: 'textbox', testId: 'public-same-label', name: '1' } }),
          expect.objectContaining({ selectorHints: { role: 'textbox', id: 'runtime-otp', name: '[REDACTED]' } }),
        ]));
      }
      if (artifact.kind === 'layout' || artifact.kind === 'styles') {
        expect(contents).toContain('Buildready');
        const fields = artifact.kind === 'layout' ? 'selectorHints' : undefined;
        for (const [, , , text, elementId, ariaRow] of publicRows) {
          const role = ariaRow.startsWith('- button') ? 'button' : 'generic';
          const row = data.elements.find((element: { text: string }) => element.text === text);
          expect(row, `${artifact.kind} row for ${text}`).toMatchObject({
            role, name: text, text, ...(fields ? { elementId } : {}),
          });
          if (fields) expect(row.selectorHints).toEqual({ role, name: text });
        }
        expect(data.elements).toContainEqual(expect.objectContaining({ name: '[REDACTED] more', text: '[REDACTED] more' }));
        expect(contents).not.toContain('cd more');
        for (const [selector, name] of [
          [{ testId: 'sensitive-same-label' }, '[REDACTED]'],
          [{ testId: 'public-same-label' }, '1'],
          [{ id: 'runtime-otp' }, '[REDACTED]'],
          [{ testId: 'label-fixture' }, '[REDACTED]'],
          [{ testId: 'title-fixture' }, '[REDACTED]'],
          [{ id: '[REDACTED]', testId: '[REDACTED]' }, 'Selector fixture'],
        ] as const) {
          expect(data.elements).toContainEqual(expect.objectContaining({
            role: 'textbox', name, ...(fields ? { [fields]: expect.objectContaining(selector) } : selector),
          }));
        }
      }
      if (artifact.kind === 'styles') expect(data.body.color).toBe('rgb(4, 2, 0)');
      substitutions += artifact.redactionCount!;
    }
    expect(manifest.artifacts.find(entry => entry.kind === 'ax')?.redactionCount).toBeGreaterThan(textPatterns.length);
    expect(manifest.redactionCount).toBe(substitutions);
  });

  it.each(['default', 'ai'] as const)('masks associated label text and fresh metadata values in %s mode', async ariaMode => {
    const layoutValue = 'test-layout  only-code';
    const stylesValue = 'test-styles-only-code';
    const artifactStore = new ArtifactStore({ repoRoot: projectRoot, artifactRoot: `.evidence-late-${ariaMode}` });
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage();
      await page.setContent(`
        <label for="labelled-otp">6<span>7</span></label><input id="labelled-otp" name="otp" value="67">
        <label for="ordinary">67</label><input id="ordinary" value="public-field">
        <label>6<span>8</span><textarea name="otp">68</textarea></label>
        <input name="otp" aria-label="92" title="92" alt="92" placeholder="92" id="92" data-testid="92" value="92">
        <p title="Copy test-dom &amp; sample">Copy <span>test-dom &amp;</span> sample</p>
        <input type="password" value="test-dom &amp; sample">
        <input id="runtime-otp" name="otp"><button>Public notice</button>
      `);
      const source = createPageCheckpointSource(page, {
        ariaMode, includeStyles: true, screenshot: async () => Buffer.from('png'),
      });
      const updateCode = (code: string) => page.locator('#runtime-otp').evaluate((field: HTMLInputElement, value) => {
        field.value = value;
        field.setAttribute('aria-label', `Current code ${value} valid`);
        field.dataset.testid = `field-${value}`;
      }, code);
      const result = await createCheckpoint({
        repoRoot: projectRoot, artifactStore, sessionId: 'sess_healthy', runId: 'run_healthy',
        name: 'late-values', browser: 'chromium', includeStyles: true,
        delta: { newConsoleErrors: 0, newPageErrors: 0, newNetworkFailures: 0 },
        source: {
          ...source,
          layoutSnapshot: async () => { await updateCode(layoutValue); return source.layoutSnapshot(); },
          stylesSnapshot: async () => { await updateCode(stylesValue); return source.stylesSnapshot!(); },
        },
      });

      const manifest = await readCheckpointJson<CheckpointManifest>(projectRoot, result.manifestPath);
      const snapshot = async (kind: 'dom' | 'ax' | 'layout' | 'styles') => {
        const artifact = manifest.artifacts.find(entry => entry.kind === kind)!;
        const contents = await readFile(path.resolve(projectRoot, artifact.path), 'utf8');
        expect(artifact.redactionCount).toBe(contents.split('[REDACTED]').length - 1);
        return contents;
      };
      const { snapshot: aria } = JSON.parse(await snapshot('ax'));
      expect(aria).toMatch(/textbox "67"(?: \[ref=[^\]]+\])?: public-field/);
      // Playwright omits the textbox value when it equals the accessible name.
      expect(aria).toMatch(/^ *- textbox "\[REDACTED\]"(?: \[ref=[^\]]+\])?$/m);
      expect(aria).not.toMatch(/textbox "68"/);
      const { html: dom } = JSON.parse(await snapshot('dom'));
      expect(dom).toContain('<label for="labelled-otp">[REDACTED]<span>[REDACTED]</span></label>');
      expect(dom).toContain('<label for="ordinary">67</label>');
      expect(dom).toContain('<label>[REDACTED]<span>[REDACTED]</span><textarea name="otp">[REDACTED]</textarea></label>');
      expect(dom).toContain('<input name="otp" ' +
        ['aria-label', 'title', 'alt', 'placeholder', 'id', 'data-testid', 'value'].map(key => `${key}="[REDACTED]"`).join(' ') + '>');
      expect(dom).toContain('title="Copy [REDACTED]"');
      expect(dom).not.toContain('test-dom');
      for (const [kind, value] of [['layout', layoutValue], ['styles', stylesValue]] as const) {
        const contents = await snapshot(kind);
        expect(contents).toContain('Current code [REDACTED] valid');
        expect(contents).toContain('field-[REDACTED]');
        expect(contents).not.toContain(value);
        expect(contents).not.toContain(value.replace(/[^a-z0-9]+/g, '_'));
      }
    } finally {
      await browser.close();
    }
  });

  it.each(['default', 'ai'] as const)('masks live DOM samples and literal marker copies in %s mode', async ariaMode => {
    const hidden = 'test-hidden-copy-value';
    const literal = 'test-before[REDACTED]after';
    const live = 'test-runtime-copy-value';
    const store = new ArtifactStore({ repoRoot: projectRoot, artifactRoot: `.evidence-live-${ariaMode}` });
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage();
      await page.setContent(`
        <input type="hidden" name="csrf" value="${hidden}"><p>Hidden copy ${hidden}</p>
        <input type="password" value="${literal}"><p>Literal copy ${literal}</p>
        <label for="short-otp"><span class="sensitive-label">83</span></label>
        <input id="short-otp" name="otp" aria-label="83" value="old"><button>83</button>
        <input id="long-otp" name="otp" aria-label="Current code ${live}" data-testid="field-${live}">
        <p>Live copy <span>${live}</span></p>
      `);
      await page.locator('#short-otp').fill('83');
      await page.locator('#long-otp').fill(live);
      const result = await createCheckpoint({
        repoRoot: projectRoot, artifactStore: store, sessionId: 'sess_healthy', runId: 'run_healthy',
        name: 'live-copies', browser: 'chromium', includeStyles: true,
        delta: { newConsoleErrors: 0, newPageErrors: 0, newNetworkFailures: 0 },
        source: createPageCheckpointSource(page, { ariaMode, includeStyles: true, screenshot: async () => Buffer.from('png') }),
      });
      const manifest = await readCheckpointJson<CheckpointManifest>(projectRoot, result.manifestPath);
      for (const artifact of snapshotArtifacts(manifest)) {
        const contents = await readFile(path.resolve(projectRoot, artifact.path), 'utf8');
        for (const value of [hidden, literal, live]) expect(contents).not.toContain(value);
        expect(contents).toContain('Literal copy [REDACTED]');
        expect(contents).toContain('Hidden copy [REDACTED]');
        expect(contents).toContain('Live copy ');
        expect(contents).not.toContain('data-probefn-');
        if (artifact.kind === 'dom') {
          const { html } = JSON.parse(contents);
          expect(html).toContain('<span class="sensitive-label">[REDACTED]</span>');
          expect(html).toContain('id="short-otp" name="otp" aria-label="[REDACTED]" value="[REDACTED]"');
          expect(html).toContain('<button>83</button>');
        } else if (artifact.kind !== 'ax') {
          const { elements } = JSON.parse(contents);
          expect(elements).toContainEqual(expect.objectContaining({ role: 'button', text: '83' }));
          expect(elements.filter((row: { text: string }) => row.text === '83')).toHaveLength(1);
          expect(contents).not.toContain('el_83_generic');
        }
      }
      expect(await page.locator('#short-otp').inputValue()).toBe('83');
      expect(await page.locator('.sensitive-label').textContent()).toBe('83');
    } finally {
      await browser.close();
    }
  });

  it.each(['default', 'ai'] as const)('masks nested control copies and previous label values in %s mode', async ariaMode => {
    const shadow = 'test-shadow-copy-value';
    const inner = 'test-inner-shadow-value';
    const frame = 'test-frame-copy-value';
    const store = new ArtifactStore({ repoRoot: projectRoot, artifactRoot: `.evidence-nested-${ariaMode}` });
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage();
      await page.setContent(`
        <div id="host"></div><p title="Copy ${shadow}">Shadow copy <b>${shadow}</b></p><p>Inner copy ${inner}</p>
        <iframe srcdoc='<input name="otp">'></iframe><p>Frame copy ${frame}</p>
        <label for="stale-label"><span>71</span></label><input id="stale-label" name="otp" value="71"><button>71</button>
        <input name="otp" aria-label="73" title="73" data-testid="73" value="73"><button>73</button>
        <label for="stale-area">76</label><textarea id="stale-area" name="otp">76</textarea>
        <div>TOKEN=<label for="joined">75</label></div><input id="joined" name="otp" value="75">
      `);
      await page.locator('#host').evaluate((host, [outerValue, innerValue]) => {
        const add = (parent: Element, value: string) => {
          const root = parent.attachShadow({ mode: 'open' });
          const field = document.createElement('input');
          field.name = 'otp';
          field.value = value;
          const child = document.createElement('div');
          root.append(field, child);
          return child;
        };
        add(add(host, outerValue!), innerValue!);
      }, [shadow, inner]);
      await page.frameLocator('iframe').locator('input').fill(frame);
      await page.locator('#stale-label').fill('72');
      await page.getByTestId('73').fill('74');
      await page.locator('#stale-area').fill('77');
      const result = await createCheckpoint({
        repoRoot: projectRoot, artifactStore: store, sessionId: 'sess_healthy', runId: 'run_healthy',
        name: 'nested-copies', browser: 'chromium', includeStyles: true,
        delta: { newConsoleErrors: 0, newPageErrors: 0, newNetworkFailures: 0 },
        source: createPageCheckpointSource(page, { ariaMode, includeStyles: true, screenshot: async () => Buffer.from('png') }),
      });
      const manifest = await readCheckpointJson<CheckpointManifest>(projectRoot, result.manifestPath);
      for (const artifact of snapshotArtifacts(manifest)) {
        const contents = await readFile(path.resolve(projectRoot, artifact.path), 'utf8');
        for (const value of [shadow, inner, frame]) expect(contents).not.toContain(value);
        for (const copy of ['Inner', 'Frame']) expect(contents).toContain(`${copy} copy [REDACTED]`);
        expect(artifact.redactionCount, artifact.kind).toBe(contents.split('[REDACTED]').length - 1);
        const data = JSON.parse(contents);
        if (artifact.kind === 'dom') {
          expect(data.html).toContain('<p title="Copy [REDACTED]">Shadow copy <b>[REDACTED]</b></p>');
          expect(data.html).toContain('<label for="stale-label"><span>[REDACTED]</span></label>');
          expect(data.html).toContain('<button>71</button>');
          expect(data.html).toContain('<button>73</button>');
        } else if (artifact.kind === 'ax') {
          const rows = data.snapshot.split('\n').filter((row: string) => /\b7\d\b/.test(row));
          expect(rows.map((row: string) => row.trim().replace(/ \[[^\]]+\]/g, ''))).toEqual(['- button "71"', '- button "73"']);
        } else {
          const rows: Array<{ role: string; name: string; text: string }> = data.elements;
          expect(rows.filter(row => /^7\d$/.test(row.name) || /^7\d$/.test(row.text)).map(row => [row.role, row.text]))
            .toEqual([['button', '71'], ['button', '73']]);
          expect(rows).toContainEqual(expect.objectContaining({ text: 'TOKEN=[REDACTED]' }));
        }
      }
    } finally {
      await browser.close();
    }
  });

  it.each(['default', 'ai'] as const)('captures rows outside page control and before focus probes in %s mode', async ariaMode => {
    const area = 'test-area-value';
    const apiKey = 'test-api-underscore-value';
    const kelvin = 'test-kelvin-live-value';
    const store = new ArtifactStore({ repoRoot: projectRoot, artifactRoot: `.evidence-isolated-${ariaMode}` });
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage();
      await page.setContent(`
        <textarea name="otp">K5</textarea><textarea name="otp">${area}</textarea><p>Area copy ${area}</p>
        <input type="text" name="api_key" value="${apiKey}"><p>Key copy ${apiKey}</p>
        <input id="kelvin" name="to\u212aen" value="old"><p>Kelvin copy ${kelvin}</p>
        <label><input type="radio" name="otp_method" value="authenticator">authenticator</label><p>Use an authenticator app</p>
        <button id="probe">Probe</button><div id="resized" style="width:100px;overflow:hidden">Resized row</div>
      `);
      await page.locator('#kelvin').fill(kelvin);
      await page.evaluate(() => {
        const query = Document.prototype.querySelectorAll;
        // Hide every sensitive control from code that runs in the page's own world.
        document.querySelectorAll = ((selector: string) =>
          query.call(document, selector === '*' ? selector : 'missing')) as typeof document.querySelectorAll;
        document.getElementById('probe')!.addEventListener('focus', () => {
          document.getElementById('resized')!.innerHTML = '<div style="width:900px">Resized row</div>';
        });
      });
      const result = await createCheckpoint({
        repoRoot: projectRoot, artifactStore: store, sessionId: 'sess_healthy', runId: 'run_healthy',
        name: 'isolated', browser: 'chromium', includeStyles: true,
        delta: { newConsoleErrors: 0, newPageErrors: 0, newNetworkFailures: 0 },
        source: createPageCheckpointSource(page, { ariaMode, includeStyles: true, screenshot: async () => Buffer.from('png') }),
      });
      const manifest = await readCheckpointJson<CheckpointManifest>(projectRoot, result.manifestPath);
      for (const artifact of snapshotArtifacts(manifest)) {
        const contents = await readFile(path.resolve(projectRoot, artifact.path), 'utf8');
        for (const value of ['K5', area, apiKey, kelvin]) expect(contents, artifact.kind).not.toContain(value);
        for (const copy of ['Area', 'Key', 'Kelvin']) expect(contents).toContain(`${copy} copy [REDACTED]`);
        expect(contents).toContain('Use an authenticator app');
        if (artifact.kind !== 'styles') continue;
        const { elements } = JSON.parse(contents);
        expect(elements.find((row: { id?: string }) => row.id === 'resized')).toMatchObject({ clientWidth: 100, scrollWidth: 100 });
      }
      expect(await page.locator('#resized > div').count()).toBe(1);
    } finally {
      await browser.close();
    }
  });
});
