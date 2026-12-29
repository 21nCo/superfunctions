import { isAbsolute, relative, resolve, sep } from 'node:path';
import { validateLintConfig, type LintConfig, type LintConfigError, type LintSeverity, type ProjectScope } from '@superfunctions/project';
import { DEFAULT_EXCLUDE } from '@superfunctions/project/files';
import type { LintProject } from './pack.js';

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
      const resolved = patterns.filter(pattern => !isAbsolute(pattern) && !pattern.split('/').includes('..'))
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

  function forFile(file: string) {
    const ancestors = scopes.filter(({ scope }) => contains(scope.cwd, file));
    const severities = new Map<string, Promise<LintSeverity | undefined>>();

    async function evaluate(rule: string, fn?: string, fallback?: LintSeverity): Promise<LintSeverity | undefined> {
      let adoption: LintSeverity | undefined = fn ? 'info' : undefined;
      let adopted = false;
      let inScope = true;
      for (const { scope, config } of ancestors) {
        if (fn && fallback === undefined) {
          if (config.decline && Object.hasOwn(config.decline, fn)) return 'off';
          const entry = Object.hasOwn(scope.adoption, fn) ? scope.adoption[fn] : undefined;
          const scopePaths = config.scopes && Object.hasOwn(config.scopes, fn) ? config.scopes[fn] : entry?.scopePaths;
          adopted ||= entry !== undefined;
          for (const patterns of [entry?.paths, scopePaths]) {
            if (patterns && !(await paths(scope.cwd, patterns)).has(file)) inScope = false;
          }
        }
        const allow = config.allow && Object.hasOwn(config.allow, rule) ? config.allow[rule] : undefined;
        const adapterPaths = fallback === undefined && (fn === 'db' || fn === 'filefn') ? config.adapterDirs : undefined;
        for (const patterns of [allow, adapterPaths]) {
          if (patterns && (await paths(scope.cwd, patterns)).has(file)) return 'off';
        }
        for (const exception of config.exceptions ?? []) {
          if (exception.rule === rule && (!exception.expires || exception.expires >= today) &&
              (await paths(scope.cwd, exception.paths)).has(file)) return 'off';
        }
      }
      if (adopted && inScope) adoption = 'error';
      for (const { config } of ancestors) {
        if (config.rules && Object.hasOwn(config.rules, rule)) return config.rules[rule];
      }
      return fallback ?? adoption;
    }

    return (rule: string, fn?: string, fallback?: LintSeverity) => {
      let result = severities.get(rule);
      if (!result) {
        result = evaluate(rule, fn, fallback);
        severities.set(rule, result);
      }
      return result;
    };
  }

  return { functions, expired, forFile };
}
