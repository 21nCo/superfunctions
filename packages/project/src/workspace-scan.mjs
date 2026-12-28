// The child process behind readWorkspaces. It parses, compiles and walks what an untrusted project
// declares; the caller kills it at a deadline. It is JavaScript so that Node can start it from src and dist.
import { once } from 'node:events';
import { readdir, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { Worker } from 'node:worker_threads';
import { Glob } from 'glob';
import { Minimatch } from 'minimatch';
import { parseDocument, YAMLParseError } from 'yaml';
import { MAX_RESULT_CHARACTERS, SCAN_LIMIT_MESSAGE } from './scan-limits.mjs';

/** @typedef {import('./workspaces.js').Workspaces} Workspaces */
/** @typedef {{ root: string, yaml?: string, json?: string, yarnrc?: string, deadlineMs: number }} ScanInput */
/** @typedef {'npm' | 'pnpm' | 'yarn'} Manager */

const npmManifests = ['package.json'];
const pnpmManifests = ['package.json', 'package.json5', 'package.yaml'];
// On these platforms npm's glob ignores case, also in exclusions. Yarn and pnpm match case everywhere.
const npmIgnoresCase = process.platform === 'darwin' || process.platform === 'win32';

/** @param {unknown} value @returns {string[]} */
function strings(value) {
  return Array.isArray(value) ? value.filter((entry) => typeof entry === 'string' && entry.length > 0) : [];
}

/** @param {unknown} value @returns {[string, unknown][]} */
function entries(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? Object.entries(value) : [];
}

/** @param {unknown} value @returns {Record<string, string>} */
function catalog(value) {
  return Object.fromEntries(entries(value).flatMap(([name, spec]) => typeof spec === 'string' ? [[name, spec]] : []));
}

function pnpmDirectoryTraversal() {
  /** @type {Map<string, Promise<string | undefined>>} */
  const realDirectories = new Map();

  /** @param {string} directory */
  async function resolveDirectory(directory) {
    const physical = await realpath(directory).catch(() => undefined);
    if (!physical) return undefined;
    // Stop cycles on this path while keeping other aliases eligible to match.
    let child = directory;
    for (let parent = dirname(child); parent !== child; parent = dirname(child)) {
      const ancestor = await realDirectory(parent);
      if (!ancestor || physical === ancestor) return undefined;
      child = parent;
    }
    return physical;
  }

  /** @param {string} directory @returns {Promise<string | undefined>} */
  function realDirectory(directory) {
    let physical = realDirectories.get(directory);
    if (!physical) {
      physical = resolveDirectory(directory);
      realDirectories.set(directory, physical);
    }
    return physical;
  }

  /** @type {import('glob').GlobOptions['fs']} */
  const fs = {
    readdir(directory, _options, callback) {
      void realDirectory(directory)
        .then((physical) => physical ? readdir(physical, { withFileTypes: true }) : [])
        .then((entries) => callback(null, entries), (error) => callback(error));
    },
  };
  return { fs, realDirectory };
}

/** @param {string} root @param {string[]} patterns @param {Manager} manager */
async function workspaceDirectories(root, patterns, manager) {
  const pnpm = manager === 'pnpm';
  /** @type {{ directory: string, normalized: string }[]} */
  const includes = [];
  /** @type {{ directory: string, declaration?: Minimatch }[]} */
  const excludes = [];
  for (const pattern of patterns) {
    // In pnpm, !(...) starts an extglob; a separate ! negates the pattern.
    const markers = pattern.match(pnpm ? /^!(?!\()/ : /^!+/)?.[0].length ?? 0;
    const directory = pattern.slice(markers).replace(/^\.?\/+/, '');
    if (!directory) continue;
    if (markers % 2 === 1) {
      excludes.push({ directory, declaration: pnpm ? undefined : new Minimatch(directory) });
      continue;
    }
    // npm cancels earlier exclusions against the written declaration, before
    // converting backslashes to separators for the filesystem glob. Removing an
    // entry skips the next one, exactly as npm's own loop does.
    for (const [index, { declaration }] of excludes.entries()) {
      if (declaration?.match(directory)) excludes.splice(index, 1);
    }
    const normalized = pnpm ? directory : directory.replace(/\\/g, '/').replace(/^\.?\/+/, '');
    includes.push({ directory, normalized });
  }

  const manifests = pnpm ? pnpmManifests : npmManifests;
  /** @param {string} directory */
  const manifestPatterns = (directory) => manifests.map((name) => `${directory.replace(/\/+$/, '')}/${name}`);
  const positive = includes
    .filter(({ directory }) => !excludes.some(({ declaration }) => declaration?.match(directory)))
    .flatMap(({ normalized }) => normalized ? manifestPatterns(normalized) : []);
  // Compile manifest exclusions once. Glob's string ignores recompile expanded
  // patterns, which can reinterpret an escaped brace as an active brace.
  const negative = excludes.flatMap(({ directory }) =>
    manifestPatterns(directory).map((pattern) =>
      new Minimatch(pattern, {
        dot: true, nonegate: true, nocomment: true, optimizationLevel: 2, nocase: manager === 'npm' && npmIgnoresCase,
      })));
  const traversal = pnpm ? pnpmDirectoryTraversal() : undefined;
  const files = await new Glob(positive, {
    cwd: root,
    absolute: true,
    nodir: true,
    follow: pnpm,
    fs: traversal?.fs,
    ignore: ['**/node_modules/**', '**/bower_components/**'],
  }).walk();
  /** @type {Set<string>} */
  const members = new Set();
  for (const file of files) {
    const relativePath = relative(root, file).split(sep).join('/');
    if (negative.some((pattern) => pattern.match(isAbsolute(pattern.pattern) ? file : relativePath))) continue;
    const member = resolve(dirname(file));
    if (member !== root && (!traversal || await traversal.realDirectory(member))) members.add(member);
  }
  return [...members].sort();
}

/** @param {string} source @param {import('yaml').ParseOptions & import('yaml').DocumentOptions} [options] */
function parseYaml(source, options) {
  // Keep plain YAML scalars like 1.0 intact when they are used as dependency specs, but read null as null.
  const document = parseDocument(source, {
    schema: 'failsafe', customTags: ['null'], merge: true, logLevel: 'error', ...options,
  });
  if (document.errors.length) throw document.errors[0];
  return document.toJS({ maxAliasCount: -1 });
}

/** @param {string} source */
function parsePnpmManifest(source) {
  try {
    return parseYaml(source);
  } catch (cause) {
    throw new Error('Cannot parse pnpm-workspace.yaml', { cause });
  }
}

/** @param {string} source */
function parseYarnrc(source) {
  try {
    // Yarn lets a repeated key replace the earlier one.
    return parseYaml(source, { uniqueKeys: false });
  } catch (error) {
    // The file can hold registry tokens, and the parser's message quotes the source.
    const line = error instanceof YAMLParseError ? error.linePos?.[0].line : undefined;
    throw new Error(`Cannot parse .yarnrc.yml${line ? ` at line ${line}` : ''}`);
  }
}

/** @param {{ catalog?: unknown, catalogs?: unknown } | null | undefined} manifest */
function readCatalogs(manifest) {
  /** @type {Workspaces['catalogs']} */
  const catalogs = Object.fromEntries(entries(manifest?.catalogs).map(([name, value]) => [name, catalog(value)]));
  if (manifest?.catalog != null) catalogs.default = catalog(manifest.catalog);
  return catalogs;
}

/** @param {string} source */
function parsePackageJson(source) {
  const manifest = JSON.parse(source.replace(/^\uFEFF/, ''));
  const declared = manifest?.workspaces;
  return {
    packageManager: manifest?.packageManager,
    patterns: strings(Array.isArray(declared) ? declared : declared?.packages),
  };
}

/** Yarn 1 reads neither catalogs nor the workspaces of a member, but hands over to a release in `.yarnrc.yml`.
 * @param {unknown} packageManager @param {string | undefined} yarnrc */
function usesModernYarn(packageManager, yarnrc) {
  if (typeof packageManager !== 'string') return yarnrc !== undefined;
  return packageManager.startsWith('yarn@') && (yarnrc !== undefined || !/^yarn@[01]\./.test(packageManager));
}

/** The caller owns the one reader with limits on file type and size.
 * @param {string} file @returns {Promise<string>} */
async function readFromCaller(file) {
  process.send?.({ read: file });
  const [{ source }] = await once(process, 'message');
  return source ?? '{}';
}

/** @param {string} directory */
async function memberPatterns(directory) {
  const file = join(directory, 'package.json');
  const source = await readFromCaller(file);
  try {
    return parsePackageJson(source).patterns;
  } catch (cause) {
    throw new Error(`Cannot parse ${file}`, { cause });
  }
}

/** Yarn also reads the workspaces that each member declares, relative to that member.
 * @param {string} root @param {string[]} rootPatterns */
async function yarnWorkspaceDirectories(root, rootPatterns) {
  // Each directory maps to its real path and those of the members that led to it, so that a symlink cycle ends.
  const found = new Map([[root, [await realpath(root)]]]);
  // The loop also visits the members that it adds.
  for (const [directory, ancestors] of found) {
    const patterns = directory === root ? rootPatterns : await memberPatterns(directory);
    if (!patterns.length) continue;
    for (const member of await workspaceDirectories(directory, patterns, 'yarn')) {
      if (found.has(member)) continue;
      const physical = await realpath(member);
      if (!ancestors.includes(physical)) found.set(member, [...ancestors, physical]);
    }
  }
  found.delete(root);
  return [...found.keys()].sort();
}

/** @param {ScanInput} input @returns {Promise<Workspaces>} */
async function readDeclaration({ root, yaml, json, yarnrc }) {
  if (yaml !== undefined) {
    // Like pnpm, treat a null field as absent, and absent packages as the root alone.
    const manifest = parsePnpmManifest(yaml);
    const patterns = manifest?.packages == null ? ['.'] : strings(manifest.packages);
    return { patterns, directories: await workspaceDirectories(root, patterns, 'pnpm'), catalogs: readCatalogs(manifest) };
  }
  const { packageManager, patterns } = parsePackageJson(json ?? '{}');
  if (!usesModernYarn(packageManager, yarnrc)) {
    return { patterns, directories: await workspaceDirectories(root, patterns, 'npm'), catalogs: {} };
  }
  const catalogs = yarnrc === undefined ? {} : readCatalogs(parseYarnrc(yarnrc));
  return { patterns, directories: await yarnWorkspaceDirectories(root, patterns), catalogs };
}

/** @param {ScanInput} input @returns {Promise<Workspaces>} */
async function scan(input) {
  const workspaces = await readDeclaration(input);
  let size = 0;
  // Stop at the limit: the whole text can be longer than the longest string.
  JSON.stringify(workspaces, (key, value) => {
    size += key.length + (typeof value === 'string' ? value.length : 0);
    if (size > MAX_RESULT_CHARACTERS) throw new Error(SCAN_LIMIT_MESSAGE);
    return value;
  });
  return workspaces;
}

// The listener also keeps this process alive until the caller has the result and kills it.
process.on('message', async (/** @type {ScanInput | { source?: string }} */ input) => {
  if (!('root' in input)) return; // An answer to readFromCaller.
  // Without its parent nobody kills this process, and this thread can be too busy to notice.
  new Worker("setTimeout(() => process.kill(process.pid, 'SIGKILL'), require('node:worker_threads').workerData)",
    { eval: true, workerData: input.deadlineMs }).unref();
  process.send?.(await scan(input).then((workspaces) => ({ workspaces }), (error) => ({ error })));
});
