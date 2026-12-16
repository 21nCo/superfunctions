// Acceptance check for the packed package: packs it, installs the tarball in a clean temporary project with normal
// npm resolution, runs `npx probefn --help` (the bin of @probefn/cli), lists the MCP tools over stdio from the installed
// package's folder, and checks that the tarball holds no source or test trees and that the production audit reports no
// high or critical advisories. It publishes nothing and downloads no browser.
// Build first: `npm run build`, and stage the macOS helpers with `probefn/macos-helper/scripts/build.sh`.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const packageDir = path.resolve(import.meta.dirname, '..');
const work = await mkdtemp(path.join(tmpdir(), 'probefn-install-'));
const run = (command, args, cwd, options = {}) => execFileSync(command, args, { cwd, encoding: 'utf8', timeout: 300000, ...options });
try {
  const [packed] = JSON.parse(run('npm', ['pack', '--json', '--ignore-scripts', '--pack-destination', work], packageDir));
  const paths = packed.files.map(file => file.path);
  assert.ok(paths.includes('dist/bin.js'), 'the tarball holds dist/bin.js');
  assert.ok(paths.includes('README.md'), 'the tarball holds README.md');
  for (const arch of ['arm64', 'x64']) {
    assert.ok(paths.includes(`macos-helper/${arch}/probefn-macos-helper`), `the tarball holds the ${arch} macOS helper (stage it first: probefn/macos-helper/scripts/build.sh)`);
  }
  assert.deepEqual(paths.filter(file => /(^|\/)(src|test|scripts)\//.test(file) || file.endsWith('.ts')), [], 'the tarball holds no source, test or script files');

  const project = path.join(work, 'project');
  await mkdir(project);
  await writeFile(path.join(project, 'package.json'), JSON.stringify({ name: 'probefn-install-check', private: true, type: 'module' }));
  run('npm', ['install', '--no-audit', '--no-fund', path.join(work, packed.filename)], project);

  const help = run('npx', ['--no-install', 'probefn', '--help'], project);
  assert.match(help, /Usage: probefn <command>/);
  assert.match(help, /probefn browsers install/);

  const listing = `
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
const transport = new StdioClientTransport({ command: process.execPath, args: [${JSON.stringify(`node_modules/${packed.name}/dist/bin.js`)}, 'mcp', 'serve', '--stdio'], stderr: 'ignore' });
const client = new Client({ name: 'install-check', version: '0.0.0' });
await client.connect(transport);
const { tools } = await client.listTools();
console.log(JSON.stringify(tools.map(tool => tool.name)));
await client.close();
`;
  await writeFile(path.join(project, 'list-tools.mjs'), listing);
  const tools = JSON.parse(run(process.execPath, ['list-tools.mjs'], project).trim().split('\n').at(-1));
  assert.ok(tools.length > 0 && tools.every(name => name.startsWith('probefn_')), 'the MCP server lists the probefn tools');
  assert.ok(tools.includes('probefn_session_start'));

  let audit;
  try {
    audit = run('npm', ['audit', '--omit=dev', '--json'], project);
  } catch (error) {
    // npm audit exits non-zero when it finds advisories; its report is still on stdout.
    audit = error.stdout;
  }
  const vulnerabilities = JSON.parse(audit ?? '{}').metadata?.vulnerabilities;
  // A registry error returns JSON without the severity counts: that is a failed audit, not a clean one.
  assert.ok(['high', 'critical', 'total'].every(level => Number.isInteger(vulnerabilities?.[level])), `the production audit did not report severity counts: ${audit}`);
  assert.equal(vulnerabilities.high + vulnerabilities.critical, 0, `production audit: ${JSON.stringify(vulnerabilities)}`);
  console.log(`probefn ${packed.version}: ${paths.length} files, ${tools.length} MCP tools, audit ${JSON.stringify(vulnerabilities)}`);
} finally {
  await rm(work, { recursive: true, force: true });
}
