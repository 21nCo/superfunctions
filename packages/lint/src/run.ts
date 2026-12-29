import { constants } from 'node:fs';
import { lstat, open, readlink, realpath, type FileHandle } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { DEFAULT_EXCLUDE } from '@superfunctions/project/files';
import { loadSource } from '@superfunctions/project/source';
import { BUILT_IN_FACETS, readFile } from './facets.js';
import { fingerprint } from './fingerprint.js';
import { compile } from './match.js';
import { declares, ENGINE_VERSION, satisfies, type LintProject, type Pack, type Rule } from './pack.js';

export interface Finding {
  rule: string;
  pack: string;
  /** Path from the project directory, with forward slashes. */
  file: string;
  line: number;
  column: number;
  message: string;
  match: string;
  fingerprint: string;
  suggestion?: string;
}

export interface LintOptions {
  project: LintProject;
  packs: Pack[];
  includeTests?: boolean;
}

const PATTERNS = ['**/*.{ts,tsx,js,jsx,mjs,cjs,svelte,vue,astro,sql}'];
const OUTPUT = DEFAULT_EXCLUDE.filter(pattern => !/test|spec|mock/.test(pattern));
// Darwin's O_NOFOLLOW_ANY from <sys/fcntl.h> protects each component of the canonical path.
const READ_FLAGS = constants.O_RDONLY | constants.O_NONBLOCK |
  (process.platform === 'darwin' ? 0x20000000 : constants.O_NOFOLLOW ?? 0);

async function verifiesOpenPath(file: FileHandle, path: string, resolved: string) {
  const opened = await file.stat({ bigint: true });
  if (!opened.isFile() || opened.dev === 0n || opened.ino === 0n) return false;
  const current = await lstat(resolved, { bigint: true });
  return current.isFile() && current.dev === opened.dev && current.ino === opened.ino && await realpath(path) === resolved;
}

export async function readSource(path: string, rootPrefix: string, platform = process.platform) {
  try {
    const resolved = await realpath(path);
    if (!resolved.startsWith(rootPrefix)) return undefined;
    const file = await open(resolved, READ_FLAGS);
    try {
      if (platform === 'linux' || platform === 'darwin') {
        if (!(await file.stat()).isFile()) return undefined;
        // Verify the opened path on Linux in case an ancestor changed after realpath.
        if (platform === 'linux' && !(await readlink(`/proc/self/fd/${file.fd}`)).startsWith(rootPrefix)) return undefined;
      } else if (!await verifiesOpenPath(file, path, resolved).catch(() => false)) return undefined;
      return await file.readFile('utf8');
    } finally {
      await file.close();
    }
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'ELOOP', 'EISDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return undefined;
    throw error;
  }
}

function prepare(pack: Pack, rule: Rule) {
  if (!rule.match && !rule.check) throw new Error(`Rule ${rule.id} has neither match nor check`);
  try {
    if (rule.appliesWhen) satisfies([0, 0, 0], rule.appliesWhen.range);
    return { pack, rule, test: rule.match && compile(rule.match) };
  } catch (cause) {
    throw new Error(`Rule ${rule.id} is invalid. ${(cause as Error).message}`, { cause });
  }
}

/** Runs every rule of the packs over the project's source files. Findings are in file and line order. */
export async function runLint({ project, packs, includeTests = false }: LintOptions): Promise<Finding[]> {
  for (const { id, engine } of packs) {
    if (!satisfies(ENGINE_VERSION.split('.').map(Number), engine)) {
      throw new Error(`Pack ${id} needs lint engine ${engine}, and this is ${ENGINE_VERSION}`);
    }
  }
  const rules = packs.flatMap(pack => pack.rules.map(rule => prepare(pack, rule)));
  const entries = packs.flatMap(pack => Object.entries(pack.facets ?? {}));
  const names = [...BUILT_IN_FACETS, ...entries.map(([name]) => name)];
  if (new Set(names).size !== names.length) throw new Error('Pack facet names must be unique and may not replace built-in facets');
  const rulePacks = new Map<string, string>();
  for (const { pack, rule } of rules) {
    const firstPack = rulePacks.get(rule.id);
    if (firstPack !== undefined) throw new Error(`Rule IDs must be unique. Rule ${rule.id} appears in packs ${firstPack} and ${pack.id}`);
    rulePacks.set(rule.id, pack.id);
  }
  const facets = Object.fromEntries(entries);
  const loaded = await loadSource();
  const typescript = loaded.status === 'loaded' ? loaded.source : undefined;
  const findings = new Map<string, Finding>();
  const rootPrefix = join(await realpath(project.cwd), sep);

  for (const absolute of (await project.walkFiles({ patterns: PATTERNS, exclude: includeTests ? OUTPUT : DEFAULT_EXCLUDE })).sort()) {
    const path = relative(project.cwd, absolute).split(sep).join('/');
    const source = await readSource(absolute, rootPrefix);
    if (source === undefined) continue;
    const file = readFile(path, source, facets, typescript);
    const scopes = project.scopes.filter(({ cwd }) => cwd === project.cwd || absolute.startsWith(cwd + sep));
    for (const { pack, rule, test } of rules) {
      const { appliesWhen } = rule;
      if (appliesWhen && !scopes.some(scope => scope.dependencies.some(item => declares(item, appliesWhen)))) continue;
      const report = ({ match, index, message = rule.message, suggestion }: {
        match: string; index: number; message?: string; suggestion?: string;
      }) => {
        const before = file.source.slice(0, index);
        const line = before.split('\n').length;
        findings.set(JSON.stringify([rule.id, path, index, match]), {
          rule: rule.id, pack: pack.id, file: path, line, column: index - before.lastIndexOf('\n'), message, match,
          fingerprint: fingerprint(rule.id, path, match), ...(suggestion !== undefined && { suggestion }),
        });
      };
      const result = test?.(file);
      // A rule of `not` alone matches the file as a whole.
      if (result) for (const { value, index } of result.found.length > 0 ? result.found : [{ value: '', index: 0 }]) report({ match: value, index });
      await rule.check?.(file, { project, report });
    }
  }
  const order = (a: string | number, b: string | number) => a < b ? -1 : a > b ? 1 : 0;
  return [...findings.values()].sort((a, b) => order(a.file, b.file) || a.line - b.line || a.column - b.column ||
    order(a.rule, b.rule) || order(a.match, b.match));
}
