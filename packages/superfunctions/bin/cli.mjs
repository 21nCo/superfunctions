#!/usr/bin/env node
// The command of a product's bare (unscoped) npm package: `npx <product>` runs the product's scoped CLI package at
// exactly this package's version. package.json names that CLI in "frontDoor": { "cli": "<scoped CLI package>" }, and
// every bin of this package runs the CLI's bin named after this package (other bins are aliases of it).
//
// It imports nothing but Node.js built-ins. A bare package that also exports a core never depends on its CLI, so an
// importer of the core installs, loads and bundles none of the CLI; this command makes the CLI available only when it
// runs. A copy of the CLI at this exact version that Node.js can find from here (a CLI-only bare package depends on
// it) runs with Node.js; otherwise npm installs that exact version in a temporary directory. Either way
// the CLI runs as a child process with this terminal, and this command exits as it did. The CLI is told the exact
// version expected (BARE_EXPECTED_CLI) and refuses to run as any other.
//
// Nothing here goes through a shell. The CLI or npm starts with an argument array (shell: false), the program is
// either this Node.js or npm, and the names and version that make up the npm command come from this package's own
// manifest and are checked before use: package names must be valid npm names and the version strict semver, so none
// can carry an option or a path. The command's own arguments go directly to the CLI unchanged.
//
// The release gate keeps this file byte-for-byte identical to the shared template in every bare package.
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { constants, tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { debuglog } from 'node:util';

const manifestUrl = new URL('../package.json', import.meta.url);
const own = JSON.parse(readFileSync(manifestUrl, 'utf8'));
const cli = own.frontDoor?.cli;
const spec = `${cli}@${own.version}`;

function fail(message) {
  console.error(`${typeof own.name === 'string' ? own.name : 'bare package'}: ${message}`);
  process.exit(1);
}

// npm package names, a little stricter than npm: lowercase, URL-safe, at most 214 characters, and each part starting
// with a letter or digit (so never with - as an option does); and strict semver with no leading zeros, as release
// tags use.
const NAME_PART = '[a-z0-9][a-z0-9-._~]*';
const BARE_NAME = new RegExp(`^${NAME_PART}$`);
const SCOPED_NAME = new RegExp(`^@${NAME_PART}/${NAME_PART}$`);
const NUMBER = '(?:0|[1-9][0-9]*)';
const IDENTIFIER = '(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)';
const SEMVER = new RegExp(`^${NUMBER}\\.${NUMBER}\\.${NUMBER}(?:-${IDENTIFIER}(?:\\.${IDENTIFIER})*)?(?:\\+[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?$`);
// npm also refuses these as package names.
const RESERVED_NAMES = new Set(['node_modules', 'favicon.ico']);
const validName = (name, pattern) => typeof name === 'string' && name.length <= 214 && pattern.test(name) && !RESERVED_NAMES.has(name);

// The CLI's bin file in packageDir, as a real path: undefined unless packageDir holds the CLI at this exact version
// with a bin named after this package that exists and, once symlinks are resolved, stays inside the CLI package.
function binIn(packageDir) {
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(path.join(packageDir, 'package.json'), 'utf8'));
  } catch {
    return undefined;
  }
  if (manifest?.name !== cli || manifest.version !== own.version) return undefined;
  const bin = typeof manifest.bin === 'string' ? { [cli.split('/').pop()]: manifest.bin } : manifest.bin;
  const file = bin?.[own.name];
  if (typeof file !== 'string') return undefined;
  let realDir;
  let resolved;
  try {
    realDir = realpathSync(packageDir);
    // npm treats a backslash in a bin path as a folder separator on every platform.
    resolved = realpathSync(path.resolve(packageDir, file.replaceAll('\\', '/')));
  } catch {
    return undefined;
  }
  const relative = path.relative(realDir, resolved);
  if (relative === '' || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return undefined;
  return resolved;
}

// A copy of the CLI at this version in the node_modules folders Node.js searches from this package. Every folder is
// tried, so a project's own copy at another version never stands in for this one.
function installedBin() {
  for (const folder of createRequire(manifestUrl).resolve.paths(cli) ?? []) {
    const file = binIn(path.join(folder, ...cli.split('/')));
    if (file) return file;
  }
  return undefined;
}

// npm, run as `node <npm-cli.js>` with no shell where it can be found, so arguments reach npm unchanged: the npm that
// started this command (npx and npm exec set npm_execpath). On Windows, npm is npm.cmd, a shim for
// node_modules\npm\bin\npm-cli.js in its own folder, so it then takes the first PATH folder holding both, and finally
// the npm installed with Node.js. Elsewhere `npm` from PATH is an executable script that needs no shell.
function npmCommand() {
  const launcher = process.env.npm_execpath;
  if (launcher && path.isAbsolute(launcher) && /(?:^|[\\/])np[mx]-cli\.js$/.test(launcher)) {
    const npmCli = path.join(path.dirname(launcher), 'npm-cli.js');
    if (existsSync(npmCli)) return [process.execPath, [npmCli]];
  }
  if (process.platform !== 'win32') return ['npm', []];
  const cliIn = (folder) => path.join(folder, 'node_modules', 'npm', 'bin', 'npm-cli.js');
  for (const folder of (process.env.PATH ?? '').split(path.delimiter).filter(Boolean)) {
    if (existsSync(path.join(folder, 'npm.cmd')) && existsSync(cliIn(folder))) return [process.execPath, [cliIn(folder)]];
  }
  const bundled = cliIn(path.dirname(process.execPath));
  if (!existsSync(bundled)) fail(`could not find npm. Run npx ${spec} instead.`);
  return [process.execPath, [bundled]];
}

// Node prints the full spawn options to stderr synchronously when child-process debugging is enabled. Suppress
// those diagnostics during spawn while leaving the environment and the child's own stderr intact.
const debugSpawn = debuglog('child_process').enabled;
function spawnQuietly(command, args, options) {
  const stderr = process.stderr;
  const write = stderr.write;
  if (debugSpawn) stderr.write = function (chunk, ...rest) {
    if (typeof chunk === 'string' && chunk.startsWith('CHILD_PROCESS ')) return true;
    return write.call(this, chunk, ...rest);
  };
  try {
    return spawn(command, args, options);
  } finally {
    if (debugSpawn) stderr.write = write;
  }
}

// Runs the command with this terminal. The terminal sends Ctrl+C (SIGINT) and Ctrl+\ (SIGQUIT) to the
// whole foreground process group, the command included, so they are not passed on again (a second Ctrl+C means
// "force quit" to many CLIs); this process only waits for the command to finish. SIGTERM and SIGHUP, which a
// supervisor may send to this process alone, reach the command as SIGTERM.
async function run(command, args, startFailure, env, { stdout = 'inherit', stderr = 'inherit', cancelOnSignal = false } = {}) {
  const child = spawnQuietly(command, args, { stdio: ['inherit', stdout, stderr], env, shell: false });
  let output = '';
  let errors = '';
  child.stdout?.setEncoding('utf8').on('data', (chunk) => { output += chunk; });
  child.stderr?.setEncoding('utf8').on('data', (chunk) => { errors += chunk; });
  // npm can exit successfully after handling a signal. Keep the cancellation so no CLI starts afterward.
  let interrupted = null;
  const wait = (signal) => { if (cancelOnSignal) interrupted ??= signal; };
  const terminate = (signal) => {
    wait(signal);
    child.kill('SIGTERM');
  };
  const handlers = [['SIGINT', wait], ['SIGTERM', terminate], ['SIGHUP', terminate]];
  // Windows has no SIGQUIT to listen for.
  if (process.platform !== 'win32') handlers.push(['SIGQUIT', wait]);
  for (const [signal, handler] of handlers) process.on(signal, handler);
  try {
    return await new Promise((resolve, reject) => {
      child.once('error', (error) => reject(new Error(`${startFailure}: ${error.message}`)));
      child.once('close', (code, signal) => resolve({ code: interrupted ? null : code, signal: interrupted ?? signal, output, errors }));
    });
  } finally {
    for (const [name, handler] of handlers) process.off(name, handler);
  }
}

// A CLI behind a bare package checks this expectation against its own name and version at startup.
const EXPECTED = 'BARE_EXPECTED_CLI';

if (!validName(own.name, BARE_NAME)) fail('package.json has no valid unscoped npm package name.');
if (typeof cli !== 'string' || cli === '') fail('package.json names no CLI package in frontDoor.cli.');
if (!validName(cli, SCOPED_NAME)) fail(`frontDoor.cli ${JSON.stringify(cli)} is not a valid scoped npm package name.`);
if (typeof own.version !== 'string' || !SEMVER.test(own.version)) fail(`version ${JSON.stringify(own.version)} is not a valid semver version.`);
if (process.env[EXPECTED] === spec) {
  fail(`already launching ${spec}. Install it in this project, or run npx ${spec} from another folder.`);
}
const args = process.argv.slice(2);
const env = { ...process.env, [EXPECTED]: spec };
const runCli = (file) => run(process.execPath, [file, ...args], `could not start ${file}`, env);

// npm prefix reports ENOWORKSPACES for an explicit .npmrc selector outside an implicit workspace.
// In that case its local prefix is the nearest package.json or node_modules, or cwd if neither exists.
function localProjectDirectory() {
  const cwd = process.cwd();
  for (let directory = cwd; ; directory = path.dirname(directory)) {
    if (statSync(path.join(directory, 'package.json'), { throwIfNoEntry: false })?.isFile() ||
        statSync(path.join(directory, 'node_modules'), { throwIfNoEntry: false })?.isDirectory()) return directory;
    if (directory === path.dirname(directory)) return cwd;
  }
}

async function launch() {
  const installed = installedBin();
  if (installed !== undefined) return runCli(installed);
  if (process.env.BARE_CLI_NO_NPM === '1') {
    throw new Error(`${spec} is not installed here, and BARE_CLI_NO_NPM=1 forbids fetching it with npm.`);
  }

  const [command, prefix] = npmCommand();
  const directory = mkdtempSync(path.join(tmpdir(), 'bare-cli-'));
  try {
    const npmEnv = { ...env };
    // npm may start its own child processes while installing the package.
    for (const key of Object.keys(npmEnv)) {
      if (/^npm_config_workspaces?$/i.test(key) || (debugSpawn && key.toUpperCase() === 'NODE_DEBUG')) delete npmEnv[key];
    }
    const localMode = ['--global=false', '--location=project'];
    // Keep npm's implicit workspace root discovery while ignoring workspaces=true from npmrc.
    const project = await run(command, [...prefix, 'prefix', ...localMode, '--workspaces=null', '--json', '--loglevel=error'],
      'could not start npm', npmEnv, { stdout: 'pipe', stderr: 'pipe', cancelOnSignal: true });
    const configuredWorkspace = project.signal === null && project.code !== 0 && /"code"\s*:\s*"ENOWORKSPACES"/.test(project.output);
    if (!configuredWorkspace && project.errors) process.stderr.write(project.errors);
    if (project.code !== 0 && !configuredWorkspace) return project;
    const projectDirectory = configuredWorkspace ? localProjectDirectory() : project.output.replace(/\r?\n$/, '');
    if (!path.isAbsolute(projectDirectory)) throw new Error('npm did not return an absolute project directory.');
    // npm reads project settings from the install prefix. Preserve them in a private file for this install.
    const projectConfig = path.join(projectDirectory, '.npmrc');
    if (existsSync(projectConfig)) {
      const config = readFileSync(projectConfig, 'utf8').replace(/^[\t \uFEFF]*(['"]?)(?:workspaces?|prefix)(?:\[\])?\1[\t ]*(?:[=;#].*)?\r?$(?:\n|$)/gim, '');
      writeFileSync(path.join(directory, '.npmrc'), config, { mode: 0o600, flag: 'wx' });
    }
    const result = await run(command, [...prefix, 'install', '--prefix', directory, '--no-save', '--package-lock=false', '--package-lock-only=false',
      '--dry-run=false',
      ...localMode, '--workspaces=false', '--prefer-offline', '--no-audit', '--no-fund', '--loglevel=error', '--', spec],
    'could not start npm', npmEnv, { stdout: 'ignore', cancelOnSignal: true });
    if (result.code !== 0) return result;
    rmSync(path.join(directory, '.npmrc'), { force: true, maxRetries: 3 });
    const file = binIn(path.join(directory, 'node_modules', ...cli.split('/')));
    if (file === undefined) throw new Error(`npm did not install ${spec} with a valid ${own.name} bin.`);
    return await runCli(file);
  } finally {
    try {
      rmSync(directory, { recursive: true, force: true, maxRetries: 3 });
    } catch (error) {
      console.error(`${own.name}: could not remove temporary install: ${error.message}`);
    }
  }
}

try {
  const { code, signal } = await launch();
  process.exitCode = signal === null ? (code ?? 1) : 128 + (constants.signals[signal] ?? 0);
  if (signal !== null) process.kill(process.pid, signal);
} catch (error) {
  fail(error.message);
}
