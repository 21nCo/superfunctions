// The child process behind readWorkspaces. It parses, compiles and walks what an untrusted project
// declares; the caller kills it at a deadline. It is JavaScript so that Node can start it from src and dist.
import { once } from 'node:events';
import { constants } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { Worker } from 'node:worker_threads';
import { Glob, hasMagic } from 'glob';
import { Minimatch } from 'minimatch';
import { parseDocument, YAMLParseError } from 'yaml';
import { MAX_RESULT_CHARACTERS, SCAN_LIMIT_MESSAGE } from './scan-limits.mjs';

/** @typedef {import('./workspaces.js').WorkspaceScanResult} WorkspaceScanResult */
/** @typedef {{ root: string, yaml?: string, json?: string, yarnrc?: { source?: string } | { error: unknown }, deadlineMs: number }} ScanInput */
/** @typedef {'npm' | 'pnpm' | 'yarn'} Manager */
/** @typedef {(directory: string, physical: string) => boolean} DirectoryBoundary */

const npmManifests = ['package.json'];
const pnpmManifests = ['package.json', 'package.json5', 'package.yaml'];
const yarnIgnores = ['**/node_modules', '**/.git', '**/.yarn'];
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

/** @param {string} spec */
function expandYarnCatalogSpec(spec) {
  // Use fallbacks written in the project. Catalog lookups must not expose the host environment.
  const expanded = spec.replace(/\\?\$\{\w+:?-([^}]*)\}/g, (expression, fallback) =>
    expression.startsWith('\\') ? expression : fallback);
  return expanded.includes('${') ? undefined : expanded;
}

/** @param {unknown} value @param {boolean} [yarn] @returns {Record<string, string>} */
function catalog(value, yarn = false) {
  return Object.fromEntries(entries(value).flatMap(([name, spec]) => {
    const resolved = typeof spec !== 'string' ? undefined : yarn ? expandYarnCatalogSpec(spec) : spec;
    return resolved === undefined ? [] : [[name, resolved]];
  }));
}

/** @param {DirectoryBoundary} [insideBoundary] */
function followedDirectoryTraversal(insideBoundary) {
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
        .then((physical) => physical && (!insideBoundary || insideBoundary(directory, physical))
          ? readdir(physical, { withFileTypes: true }) : [])
        .then((entries) => callback(null, entries), (error) => callback(error));
    },
  };
  return { fs, realDirectory };
}

/** The directory that the leading names of a pattern lead to.
 * @param {string} root @param {import('glob').Glob<{}>['patterns'][number]} pattern */
function startDirectory(root, pattern) {
  let directory = root;
  /** @type {typeof pattern | null} */
  let current = pattern;
  for (let rest = current.rest(); rest; rest = current.rest()) {
    const name = current.pattern();
    if (typeof name !== 'string') break;
    directory = resolve(directory, name);
    current = rest;
  }
  return directory;
}

/** @param {string} root @param {string[]} patterns @param {Manager} manager @param {DirectoryBoundary} [insideBoundary] */
async function workspaceDirectories(root, patterns, manager, insideBoundary) {
  const npm = manager === 'npm';
  const yarn = manager === 'yarn';
  /** @type {{ directory: string, normalized: string }[]} */
  const includes = [];
  /** @type {{ directory: string, declaration?: Minimatch }[]} */
  const excludes = yarn ? yarnIgnores.map((directory) => ({ directory })) : [];
  for (const pattern of patterns) {
    // In pnpm and Yarn, !(...) starts an extglob; a separate ! negates the pattern.
    const markers = pattern.match(npm ? /^!+/ : /^!(?!\()/)?.[0].length ?? 0;
    // Yarn reads a leading slash as the root of the file system.
    const directory = pattern.slice(markers).replace(yarn ? /^\.\/+/ : /^\.?\/+/, '');
    if (!directory) continue;
    if (markers % 2 === 1) {
      excludes.push({ directory, declaration: npm ? new Minimatch(directory) : undefined });
      continue;
    }
    // npm cancels earlier exclusions against the written declaration, before
    // converting backslashes to separators for the filesystem glob. Removing an
    // entry skips the next one, exactly as npm's own loop does.
    for (const [index, { declaration }] of excludes.entries()) {
      if (declaration?.match(directory)) excludes.splice(index, 1);
    }
    const normalized = npm ? directory.replace(/\\/g, '/').replace(/^\.?\/+/, '') : directory;
    includes.push({ directory, normalized });
  }

  const manifests = manager === 'pnpm' ? pnpmManifests : npmManifests;
  /** @param {string} directory */
  const manifestPatterns = (directory) => manifests.map((name) => `${directory.replace(/\/+$/, '')}/${name}`);
  const positive = includes
    .filter(({ directory }) => !excludes.some(({ declaration }) => declaration?.match(directory)))
    .flatMap(({ normalized }) => normalized ? manifestPatterns(normalized) : []);
  // Compile manifest exclusions once. Glob's string ignores recompile expanded
  // patterns, which can reinterpret an escaped brace as an active brace.
  const negative = excludes.flatMap(({ directory }) =>
    manifestPatterns(directory).map((pattern) => ({
      matcher: new Minimatch(pattern, {
        dot: true, nonegate: true, nocomment: true, optimizationLevel: 2, nocase: npm && npmIgnoresCase,
      }),
      // Yarn does not search below a directory that such an exclusion matches.
      prunes: yarn && !directory.endsWith('/')
        && (directory.endsWith('/**') || !hasMagic(directory.slice(directory.lastIndexOf('/') + 1))),
    })));
  /** @param {string} file @param {typeof negative} [exclusions] */
  const excluded = (file, exclusions = negative) => {
    const relativePath = relative(root, file).split(sep).join('/');
    return exclusions.some(({ matcher }) => matcher.match(isAbsolute(matcher.pattern) ? file : relativePath));
  };
  const pruning = negative.filter(({ prunes }) => prunes);
  /** @param {string} directory */
  const pruned = (directory) => excluded(join(directory, 'package.json'), pruning);
  const traversal = npm ? undefined : followedDirectoryTraversal(insideBoundary);
  const glob = new Glob(positive, {
    cwd: root,
    absolute: true,
    nodir: true,
    nocase: yarn ? false : undefined,
    follow: !npm,
    fs: traversal?.fs,
    ignore: yarn
      ? { childrenIgnored: (path) => pruned(path.fullpath()) }
      : ['**/node_modules/**', '**/bower_components/**'],
  });
  // Yarn starts at the directory that the leading names of a pattern lead to, also inside an excluded one.
  const starts = new Set(yarn ? glob.patterns.map((pattern) => startDirectory(root, pattern)) : []);
  /** Glob does not ask about a directory that it reaches by name.
   * @param {string} member */
  const belowPruned = (member) => {
    for (let directory = member; !starts.has(directory); directory = dirname(directory)) {
      if (pruned(directory)) return true;
      if (directory === dirname(directory)) break;
    }
    return false;
  };
  const files = await glob.walk();
  /** @type {Set<string>} */
  const members = new Set();
  for (const file of files) {
    if (excluded(file)) continue;
    const member = resolve(dirname(file));
    if (yarn && belowPruned(member)) continue;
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

/** @param {{ catalog?: unknown, catalogs?: unknown } | null | undefined} manifest @param {boolean} [yarn] */
function readCatalogs(manifest, yarn = false) {
  /** @type {WorkspaceScanResult['catalogs']} */
  const catalogs = Object.fromEntries(entries(manifest?.catalogs).map(([name, value]) => [name, catalog(value, yarn)]));
  if (!yarn && manifest?.catalog != null) catalogs.default = catalog(manifest.catalog);
  return catalogs;
}

/** @param {string} source @param {boolean} [allowEmpty] */
function parsePackageJson(source, allowEmpty = false) {
  const text = source.replace(/^\uFEFF/, '');
  const manifest = JSON.parse(allowEmpty && text === '' ? '{}' : text);
  const declared = manifest?.workspaces;
  return {
    packageManager: manifest?.packageManager,
    patterns: strings(Array.isArray(declared) ? declared : declared?.packages),
  };
}

/** The caller owns the one reader with limits on file type and size.
 * @param {string} file @returns {Promise<string>} */
async function readFromCaller(file) {
  process.send?.({ read: file });
  const [{ source }] = await once(process, 'message');
  return source ?? '{}';
}

/** Yarn 1 marks its lockfile at the top. A lockfile can be longer than the caller reads, so read only its start.
 * @param {string} root */
async function hasModernYarnLockfile(root) {
  const handle = await open(join(root, 'yarn.lock'), constants.O_RDONLY | constants.O_NONBLOCK).catch(() => undefined);
  if (!handle) return false;
  try {
    if (!(await handle.stat()).isFile()) return false;
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(1024), 0, 1024, 0);
    return !buffer.toString('utf8', 0, bytesRead).includes('yarn lockfile v1');
  } finally {
    await handle.close();
  }
}

/** @param {string} root */
async function hasNpmLockfile(root) {
  for (const file of ['package-lock.json', 'npm-shrinkwrap.json']) {
    const info = await lstat(join(root, file)).catch(() => undefined);
    if (info?.isFile()) return true;
  }
  return false;
}

/** Yarn 1 reads neither catalogs nor the workspaces of a member, but hands over to a release in `.yarnrc.yml`.
 * @param {string} root @param {unknown} packageManager @param {ScanInput['yarnrc']} read */
async function readModernYarn(root, packageManager, read = {}) {
  const named = typeof packageManager === 'string';
  if (named && !packageManager.startsWith('yarn@')) return undefined;
  const npmLockfile = !named && await hasNpmLockfile(root);
  // A leftover .yarnrc.yml is weaker evidence than the project's sole lockfile.
  if (npmLockfile && !await hasModernYarnLockfile(root)) return undefined;
  if ('error' in read) throw read.error;
  const yarnrc = read.source;
  const modern = yarnrc !== undefined
    || (named ? !/^yarn@[01]\./.test(packageManager) : npmLockfile || await hasModernYarnLockfile(root));
  return modern ? { yarnrc } : undefined;
}

/** @param {string} directory */
async function memberPatterns(directory) {
  const file = join(directory, 'package.json');
  const source = await readFromCaller(file);
  try {
    return parsePackageJson(source, true).patterns;
  } catch {
    // The path can be a link to a private file, and the parser's message quotes the source.
    throw new Error(`Cannot parse ${file}`);
  }
}

/** @param {string} root @param {string} file */
function insideRoot(root, file) {
  const path = relative(root, file);
  return path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path);
}

/** Yarn also reads the workspaces that each member declares, relative to that member.
 * @param {string} root @param {string[]} rootPatterns */
async function yarnWorkspaceDirectories(root, rootPatterns) {
  const physicalRoot = await realpath(root);
  /** @type {DirectoryBoundary} */
  const insideBoundary = (directory, physical) => insideRoot(root, directory) && insideRoot(physicalRoot, physical);
  // Each directory maps to its real path and those of the members that led to it, so that a symlink cycle ends.
  const found = new Map([[root, [physicalRoot]]]);
  // The loop also visits the members that it adds.
  for (const [directory, ancestors] of found) {
    const patterns = directory === root ? rootPatterns : await memberPatterns(directory);
    if (!patterns.length) continue;
    for (const member of await workspaceDirectories(directory, patterns, 'yarn', insideBoundary)) {
      if (found.has(member) || !insideRoot(root, member)) continue;
      const physical = await realpath(member);
      if (!insideRoot(physicalRoot, physical) || ancestors.includes(physical)) continue;
      const manifest = await realpath(join(member, 'package.json')).catch(() => undefined);
      if (manifest && insideRoot(physicalRoot, manifest)) found.set(member, [...ancestors, physical]);
    }
  }
  found.delete(root);
  return [...found.keys()].sort();
}

/** @param {ScanInput} input @returns {Promise<WorkspaceScanResult>} */
async function readDeclaration({ root, yaml, json, yarnrc }) {
  if (yaml !== undefined) {
    // Like pnpm, treat a null field as absent, and absent packages as the root alone.
    const manifest = parsePnpmManifest(yaml);
    const patterns = manifest?.packages == null ? ['.'] : strings(manifest.packages);
    return { patterns, directories: await workspaceDirectories(root, patterns, 'pnpm'), catalogs: readCatalogs(manifest) };
  }
  const { packageManager, patterns } = parsePackageJson(json ?? '{}');
  const yarn = json === undefined ? undefined : await readModernYarn(root, packageManager, yarnrc);
  if (!yarn) {
    return { patterns, directories: await workspaceDirectories(root, patterns, 'npm'), catalogs: {} };
  }
  const manifest = yarn.yarnrc === undefined ? undefined : parseYarnrc(yarn.yarnrc);
  return {
    patterns,
    directories: await yarnWorkspaceDirectories(root, patterns),
    catalogs: readCatalogs(manifest, true),
    unnamedYarnCatalog: catalog(manifest?.catalog, true),
  };
}

/** @param {ScanInput} input @returns {Promise<WorkspaceScanResult>} */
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
