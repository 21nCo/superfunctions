import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { build } from 'esbuild';
import ts from 'typescript';
import { expect, test } from 'vitest';
import { writePrimitiveEntries } from '../scripts/build.mjs';

function esmDependencyCode(file: string, visited = new Set<string>()): string {
  if (visited.has(file)) return '';
  visited.add(file);
  const code = readFileSync(file, 'utf8');
  const imports = ts.preProcessFile(code, true).importedFiles;
  const dependencies = imports.filter(({ fileName }) => fileName.startsWith('.'));
  return [code, ...dependencies.map(({ fileName }) =>
    esmDependencyCode(path.resolve(path.dirname(file), fileName), visited))].join('\n');
}

test('primitive entry builds produce identical bytes in independent output directories', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'uifn-core-entry-test-'));
  try {
    const first = path.join(root, 'first');
    const second = path.join(root, 'second');
    await writePrimitiveEntries(first);
    await writePrimitiveEntries(second);

    const files = (directory: string): string[] => readdirSync(directory, { withFileTypes: true })
      .flatMap((entry) => entry.isDirectory()
        ? files(path.join(directory, entry.name)).map((file) => `${entry.name}/${file}`)
        : [entry.name])
      .sort();
    const expected = files(first);
    expect(expected).toContain('primitive-entries/dialog.mjs');
    expect(expected).toContain('primitive-entries/dialog.js');
    expect(expected).toContain('primitive-entries/dialog.d.ts');
    expect(expected.some((file) => file.startsWith('primitive-runtime/'))).toBe(true);
    expect(files(second)).toEqual(expected);
    let errorTables = 0;
    for (const file of expected) {
      const bytes = readFileSync(path.join(first, file));
      expect(readFileSync(path.join(second, file)).equals(bytes), file).toBe(true);
      if (file.endsWith('.mjs')) {
        errorTables += bytes.toString('utf8').split('An overlay requiring an accessible name has none.').length - 1;
      }
    }
    expect(errorTables).toBe(1);
    const meterGraph = esmDependencyCode(path.join(first, 'primitive-entries/meter.mjs'));
    expect(/createStepsController|createToastController/.test(meterGraph)).toBe(false);
    const toastGraph = esmDependencyCode(path.join(first, 'primitive-entries/toast.mjs'));
    expect(/name: "(Meter|Progress)"/.test(toastGraph)).toBe(false);
    for (const entry of ['field', 'input']) {
      expect(readFileSync(path.join(first, `primitive-entries/${entry}.mjs`), 'utf8')).toContain('../primitive-runtime/static-contract.mjs');
    }
    const dialogGraph = esmDependencyCode(path.join(first, 'primitive-entries/dialog.mjs'));
    expect(dialogGraph.match(/\bfunction createRuntimeService\w*\(/g)).toHaveLength(1);
    expect(dialogGraph.includes('[REDACTED]')).toBe(false);

    const require = createRequire(import.meta.url);
    const dialog = require(path.join(first, 'primitive-entries/dialog.js'));
    expect(Object.getOwnPropertyDescriptor(dialog, 'createDialogController')?.writable).toBe(true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);

test.each(['errors', 'controller', 'environment', 'parts', 'primitives/overlay'])('the public %s entry shares its code with the primitive entries', async (entry) => {
  const root = mkdtempSync(path.join(tmpdir(), 'uifn-core-entry-test-'));
  try {
    await writePrimitiveEntries(root);
    const file = path.join(root, `${entry}.mjs`);
    const [{ fileName }] = ts.preProcessFile(readFileSync(file, 'utf8'), true).importedFiles;
    const shared = path.resolve(path.dirname(file), fileName);
    expect(path.dirname(shared)).toBe(path.join(root, 'primitive-runtime'));
    expect(Object.keys(await import(shared)).sort()).toEqual(Object.keys(await import(`./${entry}`)).sort());
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);

test('a bundle with Select, Checkbox and RadioGroup holds the selection code once', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'uifn-core-entry-test-'));
  try {
    await writePrimitiveEntries(root);
    const contents = ['select', 'checkbox', 'radio-group']
      .map((entry) => `export * from './primitive-entries/${entry}.mjs';`).join('\n');
    const { outputFiles: [{ text }] } = await build({
      stdin: { contents, resolveDir: root }, bundle: true, format: 'esm', write: false, logLevel: 'silent',
    });
    for (const factory of ['createSelectController', 'createCheckboxController', 'createRadioGroupController']) {
      expect(text.match(new RegExp(`\\bfunction ${factory}\\(`, 'g')), factory).toHaveLength(1);
    }
    expect(text.match(/\bfunction normalizeUIFnSelectionItems\w*\(/g)).toHaveLength(1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);
