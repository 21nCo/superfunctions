import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initCommand } from '../src/commands/init.js';

describe('plugfn init', () => {
  let directory: string;
  let output: string[];

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'plugfn-init-'));
    output = [];
    vi.spyOn(console, 'log').mockImplementation((line: string) => void output.push(line));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(directory, { recursive: true, force: true });
  });

  it('writes an example that imports createPlug from the new config', async () => {
    await initCommand({ directory });

    expect(readFileSync(join(directory, 'plugfn.config.ts'), 'utf8')).toContain('export function createPlug(');
    expect(readFileSync(join(directory, 'src/example.ts'), 'utf8')).toContain("import { createPlug } from '../plugfn.config.js'");
    expect(output.join('\n')).toContain('Call createPlug() from plugfn.config.ts in your server');
  });

  it.each([
    ['no createPlug', 'export const plug = plugFn({} as never);'],
    ['createPlug only in a comment', '// export function createPlug() {}'],
    ['an async createPlug', 'export async function createPlug() {}'],
  ])('keeps an older config with %s and writes no example', async (_case, body) => {
    const config = `import { plugFn } from 'plugfn';\n${body}\n`;
    writeFileSync(join(directory, 'plugfn.config.ts'), config);

    await initCommand({ directory });

    expect(readFileSync(join(directory, 'plugfn.config.ts'), 'utf8')).toBe(config);
    expect(existsSync(join(directory, 'src/example.ts'))).toBe(false);
    expect(output.join('\n')).toContain('Skipped src/example.ts');
    expect(output.join('\n')).toContain('Configure your database and auth in plugfn.config.ts');
  });
});
