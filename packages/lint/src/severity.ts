import { isAbsolute, relative, resolve, sep } from 'node:path';
import { validateLintConfig, type LintConfig, type LintConfigError, type LintSeverity, type ProjectScope } from '@superfunctions/project';
import { DEFAULT_EXCLUDE } from '@superfunctions/project/files';
import type { LintProject } from './pack.js';

const PARENT_SEGMENT = /(?:^|\/)\.\.(?=$|\/)/;
// A dot-only fragment at a brace boundary can form a parent segment after expansion.
const BRACE_DOTS = /[{},]\.{1,2}(?=$|[/,{}])|(?:^|[/,{])\.{1,2}[{},]/;

export class LintConfigurationError extends Error {
  readonly exitCode = 2;

  constructor(readonly file: string, readonly issues: LintConfigError[]) {
    super(issues.map(({ path, message }) => `${file}${path}: ${message}`).join('\n'));
    this.name = 'LintConfigurationError';
  }
}

export function relativePath(from: string, to: string): string {
  return relative(from, to).split(sep).join('/');
}

export function contains(directory: string, file: string): boolean {
  const path = relativePath(directory, file);
  return !isAbsolute(path) && path !== '..' && !path.startsWith('../');
}

function directoryGlobs(path: string): string[] {
  const directory = path.replace(/\/+$/, '');
  if (directory.endsWith('/**') || directory === '**') return [directory];
  return [path, `${directory}/**`];
}

function readConfig({ config, configPath, cwd }: ProjectScope): LintConfig {
  const lint = config && typeof config === 'object' && Object.hasOwn(config, 'lint')
    ? (config as { lint: unknown }).lint : undefined;
  const issues = validateLintConfig(lint);
  if (issues.length) throw new LintConfigurationError(configPath ?? cwd, issues);
  return (lint as LintConfig | undefined) ?? {};
}

export function createPolicy(project: LintProject, today: string) {
  const scopes = project.scopes.map(scope => ({ scope, config: readConfig(scope) }))
    .sort((a, b) => b.scope.cwd.length - a.scope.cwd.length);
  const expired = scopes.flatMap(({ scope, config }) => (config.exceptions ?? [])
    .filter(exception => exception.expires && exception.expires < today).map(exception => ({ scope, exception })));
  const pathSets = new Map<string, Promise<Set<string>>>();

  function paths(cwd: string, patterns: string[]) {
    const key = JSON.stringify([cwd, patterns]);
    let files = pathSets.get(key);
    if (!files) {
      const resolved = patterns.filter(pattern => !isAbsolute(pattern) && !PARENT_SEGMENT.test(pattern) && !BRACE_DOTS.test(pattern))
        .map(pattern => resolve(cwd, pattern)).filter(pattern => contains(project.cwd, pattern));
      files = resolved.length === 0 ? Promise.resolve(new Set()) : project.walkFiles({
        patterns: resolved, exclude: DEFAULT_EXCLUDE.filter(pattern => !/test|spec|mock/.test(pattern)),
      }).then(files => new Set(files));
      pathSets.set(key, files);
    }
    return files;
  }

  const functions = new Set(scopes.flatMap(({ scope, config }) => [
    ...Object.keys(scope.adoption), ...Object.keys(config.decline ?? {}), ...Object.keys(config.scopes ?? {}),
  ]));

  function hasAdoptionDecision(cwd: string, fn: string): boolean {
    return scopes.some(({ scope, config }) => contains(scope.cwd, cwd) && (
      Object.hasOwn(config.decline ?? {}, fn) ||
      (Object.hasOwn(scope.adoption, fn) && scope.adoption[fn].sources.includes('lint.adopt'))
    ));
  }

  function forFile(file: string) {
    const ancestors = scopes.filter(({ scope }) => contains(scope.cwd, file));
    const severities = new Map<string, Promise<LintSeverity | undefined>>();

    async function evaluate(rule: string, fn?: string, fallback?: LintSeverity): Promise<LintSeverity | undefined> {
      let adoption: LintSeverity | undefined = fn ? 'info' : undefined;
      let adopted = false;
      let matchesAdoption = false;
      let inScope = true;
      for (const { scope, config } of ancestors) {
        if (fn) {
          if (config.decline && Object.hasOwn(config.decline, fn)) return 'off';
          const entry = Object.hasOwn(scope.adoption, fn) ? scope.adoption[fn] : undefined;
          const scopePaths = config.scopes && Object.hasOwn(config.scopes, fn) ? config.scopes[fn] : entry?.scopePaths;
          if (entry) {
            adopted = true;
            matchesAdoption ||= !entry.paths || (await paths(scope.cwd, entry.paths)).has(file);
          }
          if (scopePaths && !(await paths(scope.cwd, scopePaths)).has(file)) inScope = false;
        }
        const allow = config.allow && Object.hasOwn(config.allow, rule) ? config.allow[rule] : undefined;
        const adapterPaths = fn === 'db' || fn === 'filefn' ? config.adapterDirs?.flatMap(directoryGlobs) : undefined;
        for (const patterns of [allow, adapterPaths]) {
          if (patterns && (await paths(scope.cwd, patterns)).has(file)) return 'off';
        }
        for (const exception of config.exceptions ?? []) {
          if (exception.rule === rule && (!exception.expires || exception.expires >= today) &&
              (await paths(scope.cwd, exception.paths)).has(file)) return 'off';
        }
      }
      if (adopted && !matchesAdoption) inScope = false;
      if (matchesAdoption && inScope) adoption = 'error';
      for (const { config } of ancestors) {
        if (config.rules && Object.hasOwn(config.rules, rule)) return config.rules[rule];
      }
      return inScope ? fallback ?? adoption : 'info';
    }

    return (rule: string, fn?: string, fallback?: LintSeverity) => {
      const key = JSON.stringify([rule, fn, fallback]);
      let result = severities.get(key);
      if (!result) {
        result = evaluate(rule, fn, fallback);
        severities.set(key, result);
      }
      return result;
    };
  }

  return { functions, expired, forFile, hasAdoptionDecision };
}
