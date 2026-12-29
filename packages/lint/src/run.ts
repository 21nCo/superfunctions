import { readFile as read } from 'node:fs/promises';
import { relative, sep } from 'node:path';
import { DEFAULT_EXCLUDE } from '@superfunctions/project/files';
import { loadSource } from '@superfunctions/project/source';
import { readFile } from './facets.js';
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
  const facets = Object.assign({}, ...packs.map(pack => pack.facets));
  const loaded = await loadSource();
  const typescript = loaded.status === 'loaded' ? loaded.source : undefined;
  const findings = new Map<string, Finding>();

  for (const absolute of (await project.walkFiles({ patterns: PATTERNS, exclude: includeTests ? OUTPUT : DEFAULT_EXCLUDE })).sort()) {
    const path = relative(project.cwd, absolute).split(sep).join('/');
    const source = await read(absolute, 'utf8').catch((error: NodeJS.ErrnoException) => {
      // The walker can return a symlink whose target is missing or is a directory.
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR' || error.code === 'EISDIR') return undefined;
      throw error;
    });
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
