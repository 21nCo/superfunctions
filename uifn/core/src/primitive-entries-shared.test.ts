import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, test } from 'vitest';
import { writePrimitiveEntries } from '../scripts/build.mjs';

test('primitive entry builds produce identical bytes in independent output directories', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'uifn-core-entry-test-'));
  try {
    const first = path.join(root, 'first');
    const second = path.join(root, 'second');
    await writePrimitiveEntries(first);
    await writePrimitiveEntries(second);

    const files = (directory: string) => readdirSync(directory, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => path.relative(directory, path.join(entry.parentPath, entry.name)))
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
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);
