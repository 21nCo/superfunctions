#!/usr/bin/env node
// Checks, from source alone, that the Svelte Select keyboard cases in uifn/dom/browser/adapters still guard against
// "ResizeObserver loop completed with undelivered notifications" and that the fix they cover is in place. The cases
// themselves run in the `uifn browser` jobs; this script needs no browser, network or installed packages.
import { readFileSync } from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const raw = (file) => readFileSync(path.join(root, file), 'utf8');
const squash = (text) => text.replace(/\s+/g, ' ').trim();
/** Source without comments and with collapsed whitespace, so a commented-out line never counts. */
const code = (file) => squash(raw(file)
  .replace(/<!--[\s\S]*?-->/g, '')
  .replace(/(^|\s)\/\*[\s\S]*?\*\//g, '$1')
  .replace(/(^|\s)\/\/.*$/gm, '$1'));

const failures = [];
const check = (ok, message) => { if (!ok) failures.push(message); };
const count = (text, part) => text.split(part).length - 1;

/** The braced block that starts at the first `{` after `start`, or '' when `start` is missing. */
function block(text, start) {
  const from = text.indexOf(start);
  if (from < 0) return '';
  const open = text.indexOf('{', from + start.length - 1);
  for (let index = open, depth = 0; index >= 0 && index < text.length; index += 1) {
    if (text[index] === '{') depth += 1;
    else if (text[index] === '}' && (depth -= 1) === 0) return text.slice(open, index + 1);
  }
  return '';
}

// 1. The fix: an unchanged style string never rewrites the style attribute.
const propsFile = 'uifn/svelte/lib/internal/props.ts';
const props = code(propsFile);
const guarded = block(props, 'if (!tracked || readDeclarations(node.style, tracked.names) !== tracked.expected || losesToLaterDeclaration(node, tracked.names)) {');
check(props.includes('const tracked = inlineStyle?.text === attributes.style ? inlineStyle.tracked : null; if (!tracked ||'),
  `${propsFile}: the declarations kept for the last string must be compared only while the string is unchanged`);
const rewrite = "node.setAttribute('style', applied)";
check(guarded.includes(rewrite) && count(props, rewrite) === 1,
  `${propsFile}: the style attribute must be rewritten only when the string changed or a declaration was lost`);
check(guarded.includes('clearAppliedStyles();') && guarded.includes('inlineStyle = { text: attributes.style, original, applied, tracked: trackDeclarations(parser, attributes.style), };'),
  `${propsFile}: the applied string must be cleared and remembered inside that same condition`);
check(block(props, 'function readDeclarations(style: CSSStyleDeclaration, names: string[]): string {')
  === '{ const present = new Set(declaredNames(style)); return JSON.stringify(names.map((name) => ( [present.has(name), style.getPropertyValue(name), style.getPropertyPriority(name)] ))); }',
`${propsFile}: readDeclarations() must read every name's presence, value and priority`);
const track = block(props, 'function trackDeclarations(parser: CSSStyleDeclaration, text: string): { names: string[]; expected: string } | null {');
check(track.includes('const names = [...new Set([...declaredNames(parser), ...written])];') && track.endsWith('return unreadable ? null : { names, expected }; }'),
  `${propsFile}: trackDeclarations() must cover listed names and written shorthands, and give up when CSSOM hides a value`);

// 2. The cases run for Svelte and are neither skipped nor expected to fail.
const scenarioFile = 'uifn/dom/browser/adapters/scenario.ts';
const specFile = 'uifn/dom/browser/adapters/long-popups.spec.ts';
const scenario = code(scenarioFile);
const spec = code(specFile);
check(/ADAPTER_FRAMEWORKS = \[[^\]]*'svelte'[^\]]*\] as const/.test(scenario), `${scenarioFile}: ADAPTER_FRAMEWORKS must include svelte`);
const loop = block(spec, 'for (const framework of ADAPTER_FRAMEWORKS) {');
const openSelect = [
  "const trigger = page.getByRole('combobox', { name: 'Long select' });",
  'await trigger.focus();',
  "await page.keyboard.press('ArrowDown');",
  'const list = await controlledList(page, trigger);',
];
// The statements, in order, that open the Select, move its highlight to both ends and check the result.
for (const [title, steps] of [
  ['Select keeps the keyboard-highlighted option in view', [
    ...openSelect,
    'await expect(list).toBeVisible();',
    'await expectScrolls(list);',
    "await page.keyboard.press('End');",
    "await expect.poll(() => highlighted(page, trigger)).toBe('Option 40');",
    "await expectOptionInView(list, 'Option 40');",
    "await page.keyboard.press('Home');",
    "await expect.poll(() => highlighted(page, trigger)).toBe('Option 1');",
    "await expectOptionInView(list, 'Option 1');",
  ]],
  ['Select keeps its popup size while the keyboard moves the highlight', [
    "await page.addStyleTag({ content: '[role=\"combobox\"] { box-sizing: border-box; width: 200.359375px; }' });",
    ...openSelect,
    "await expect(list).toHaveAttribute('data-uifn-positioned', 'true');",
    "for (const [key, label] of [['End', 'Option 40'], ['Home', 'Option 1']] as const) {",
    'await trigger.evaluate((node, name) => new Promise<void>((done) => { requestAnimationFrame(() => {',
    "node.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true }));",
    'requestAnimationFrame(() => requestAnimationFrame(() => done())); }); }), key);',
    'await expect.poll(() => highlighted(page, trigger)).toBe(label);',
    'await expectOptionInView(list, label);',
  ]],
]) {
  const body = block(loop, `test(\`\${framework} ${title}\`, async ({ page }) => {`);
  // The call must be a statement of its own, not the branch of a condition.
  const before = loop.slice(0, Math.max(0, loop.indexOf(`test(\`\${framework} ${title}\``))).trimEnd();
  check(body !== '' && /[{};]$/.test(before), `${specFile}: "${title}" must run for every framework`);
  check(body.startsWith("{ await mountAdapterScenario(page, framework, 'long-popups');"), `${specFile}: "${title}" must mount the shared scenario first`);
  check(body.endsWith('await unmountAdapterScenario(page); }'), `${specFile}: "${title}" must end with the unmount error check`);
  let position = 0;
  const missing = steps.find((step) => {
    const at = body.indexOf(step, position);
    position = at + step.length;
    return at < 0;
  });
  check(missing === undefined, `${specFile}: "${title}" must still run, in order: ${missing}`);
  check(!/\bif \(|\breturn;|\btry \{|\.catch\(/.test(body), `${specFile}: "${title}" must not return early or swallow a failure`);
}
check(!/\b(?:test|describe|testInfo|info)\s*\.\s*(?:skip|fixme|fail|only|configure)\b/.test(spec), `${specFile}: no case may be skipped, focused, reconfigured or expected to fail`);
check(!/\bcontinue\b/.test(loop), `${specFile}: no framework may be left out of the loop`);

// 3. A failure is reported the first time: no retries, no filtered cases, no ignored job.
const configFile = 'uifn/dom/playwright.config.ts';
const config = code(configFile);
check(count(config, 'retries') === 1 && /\bretries: 0,/.test(config), `${configFile}: retries must stay 0`);
check(!/\b(?:grep|grepInvert|testIgnore)\b/.test(config), `${configFile}: no case may be filtered out`);
check(/\{ name: 'chromium', use: \{ \.\.\.devices\['Desktop Chrome'\] \} \}/.test(config), `${configFile}: the chromium project must run every spec`);
const testBrowser = JSON.parse(raw('uifn/dom/package.json')).scripts['test:browser'];
check(testBrowser === 'playwright test --config playwright.config.ts', 'uifn/dom/package.json: test:browser must run the whole suite without extra options');
const workflowFile = '.github/workflows/uifn-browser.yml';
const workflow = raw(workflowFile).replace(/^\s*#.*$/gm, '');
check(/^\s+engine: \[[^\]]*\bchromium\b[^\]]*\]$/m.test(workflow), `${workflowFile}: the browser job must run Chromium`);
check(/^\s+run: npm --workspace @uifn\/dom run test:browser -- --project=\$\{\{ matrix\.engine \}\}$/m.test(workflow), `${workflowFile}: the browser job must run the suite without retries or filters`);
check(!workflow.includes('continue-on-error'), `${workflowFile}: a failing job must fail the check`);

// 4. Every window error is recorded, and unmounting asserts there were none.
const mainFile = 'uifn/dom/browser/adapters/main.ts';
const main = code(mainFile);
check(main.includes("const record = (kind: string) => (...args: unknown[]) => { status.errors.push(`${kind}: ${args.map(String).join(' ')}`); };"), `${mainFile}: record() must keep every error`);
check(main.includes("window.addEventListener('error', (event) => record('error')(event.message));"), `${mainFile}: every window error must be recorded`);
check(count(main, "addEventListener('error'") === 1 && !/ResizeObserver|errors\s*=|errors\.(?!push\b)|stopImmediatePropagation|onerror/.test(main), `${mainFile}: window errors must not be filtered`);
check(block(scenario, 'export async function unmountAdapterScenario(page: Page): Promise<void> {').endsWith('expect(await adapterScenarioErrors(page)).toEqual([]); }'), `${scenarioFile}: unmounting must assert that no error was recorded`);
check(block(scenario, 'export function adapterScenarioErrors(page: Page): Promise<string[]> {') === "{ return page.evaluate(() => window.__UIFN_ADAPTER_SCENARIO__?.errors ?? ['scenario status missing']); }", `${scenarioFile}: recorded errors must be returned unfiltered`);
for (const file of [specFile, scenarioFile, 'uifn/dom/browser/adapters/svelte/mount.ts', 'uifn/dom/browser/adapters/svelte/LongPopupsScenario.svelte', 'uifn/dom/browser/adapters/index.html']) {
  check(!/ResizeObserver|addInitScript|addEventListener\('error'|onerror|\.errors\s*=|\.errors\.length/.test(code(file)), `${file}: must not intercept window errors or replace ResizeObserver`);
}

if (failures.length > 0) {
  console.error(`uifn Select resize-loop check failed:\n${failures.map((failure) => `  - ${failure}`).join('\n')}`);
  process.exit(1);
}
console.log('uifn Select resize-loop check passed.');
