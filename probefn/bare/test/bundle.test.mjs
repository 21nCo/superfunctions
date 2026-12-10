// The built bundle runs as the package's bin: the CLI answers, and the MCP server lists its tools over stdio.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const packageDir = path.resolve(import.meta.dirname, '..');
const manifest = JSON.parse(readFileSync(path.join(packageDir, 'package.json'), 'utf8'));
const bin = path.join(packageDir, manifest.bin.probefn);

test('the bundle imports no private @probefn workspace', () => {
  const source = readFileSync(bin, 'utf8');
  assert.doesNotMatch(source, /from\s+["']@probefn\//);
  assert.match(source, /^#!\/usr\/bin\/env node\n/);
});

test('probefn --help prints the usage and the Playwright browser step', () => {
  const result = spawnSync(process.execPath, [bin, '--help'], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Usage: probefn <command>/);
  assert.match(result.stdout, /probefn browsers install/);
});

test('probefn browsers install refuses an unknown browser before downloading anything', () => {
  const result = spawnSync(process.execPath, [bin, 'browsers', 'install', 'netscape'], { encoding: 'utf8' });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Unknown browser netscape/);
});

test('probefn browsers install passes --dry-run through to the installer and rejects other options', () => {
  const dryRun = spawnSync(process.execPath, [bin, 'browsers', 'install', '--dry-run', 'chromium'], { encoding: 'utf8' });
  assert.equal(dryRun.status, 0, dryRun.stderr);
  // Only a dry run prints where it would install, so this fails if the flag is dropped and a real install runs.
  assert.match(dryRun.stdout, /Install location:/);
  const other = spawnSync(process.execPath, [bin, 'browsers', 'install', '--force'], { encoding: 'utf8' });
  assert.notEqual(other.status, 0);
  assert.match(other.stderr, /Unknown option --force/);
});

test('probefn mcp serve --stdio lists the probefn tools', async () => {
  const transport = new StdioClientTransport({ command: process.execPath, args: [bin, 'mcp', 'serve', '--stdio'], stderr: 'ignore' });
  const client = new Client({ name: 'probefn-bundle-test', version: '0.0.0' });
  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    assert.ok(tools.length > 0);
    assert.ok(tools.every(tool => tool.name.startsWith('probefn_')), tools.map(tool => tool.name).join(', '));
    assert.ok(tools.some(tool => tool.name === 'probefn_session_start'));
  } finally {
    await client.close();
  }
});
