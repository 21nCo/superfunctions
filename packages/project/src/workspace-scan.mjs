// The child process behind readWorkspaces. It parses, compiles and walks what an untrusted project
// declares; the caller kills it at a deadline. It is JavaScript so that Node can start it from src and dist.
import { readdir, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { Worker } from 'node:worker_threads';
import { Glob } from 'glob';
import { Minimatch } from 'minimatch';
import { parseDocument } from 'yaml';
import { MAX_RESULT_CHARACTERS, SCAN_LIMIT_MESSAGE } from './scan-limits.mjs';

/** @typedef {import('./workspaces.js').Workspaces} Workspaces */
/** @typedef {{ root: string, yaml?: string, json?: string, deadlineMs: number }} ScanInput */

const npmManifests = ['package.json'];
const pnpmManifests = ['package.json', 'package.json5', 'package.yaml'];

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

/** @param {string} root @param {string[]} patterns @param {boolean} pnpm */
async function workspaceDirectories(root, patterns, pnpm) {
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
      new Minimatch(pattern, { dot: true, nonegate: true, nocomment: true, optimizationLevel: 2 })));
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

/** @param {string} source */
function parsePnpmManifest(source) {
  try {
    // Keep plain YAML scalars like 1.0 intact when they are used as dependency specs, but read null as null.
    const document = parseDocument(source, { schema: 'failsafe', customTags: ['null'], merge: true, logLevel: 'error' });
    if (document.errors.length) throw document.errors[0];
    return document.toJS({ maxAliasCount: -1 });
  } catch (cause) {
    throw new Error('Cannot parse pnpm-workspace.yaml', { cause });
  }
}

/** @param {ScanInput} input @returns {Promise<Workspaces>} */
async function scan({ root, yaml, json }) {
  let patterns;
  /** @type {Workspaces['catalogs']} */
  let catalogs = {};
  if (yaml !== undefined) {
    // Like pnpm, treat a null field as absent, and absent packages as the root alone.
    const manifest = parsePnpmManifest(yaml);
    patterns = manifest?.packages == null ? ['.'] : strings(manifest.packages);
    catalogs = Object.fromEntries(entries(manifest?.catalogs).map(([name, value]) => [name, catalog(value)]));
    if (manifest?.catalog != null) catalogs.default = catalog(manifest.catalog);
  } else {
    const declared = json === undefined ? undefined : JSON.parse(json)?.workspaces;
    patterns = strings(Array.isArray(declared) ? declared : declared?.packages);
  }
  const workspaces = { patterns, directories: await workspaceDirectories(root, patterns, yaml !== undefined), catalogs };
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
process.on('message', async (/** @type {ScanInput} */ input) => {
  // Without its parent nobody kills this process, and this thread can be too busy to notice.
  new Worker("setTimeout(() => process.kill(process.pid, 'SIGKILL'), require('node:worker_threads').workerData)",
    { eval: true, workerData: input.deadlineMs }).unref();
  process.send?.(await scan(input).then((workspaces) => ({ workspaces }), (error) => ({ error })));
});
