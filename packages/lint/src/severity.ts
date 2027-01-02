import { isAbsolute, join, relative, sep } from 'node:path';
import { validateLintConfig, type LintConfig, type LintConfigError, type LintSeverity, type ProjectScope } from '@superfunctions/project';
import { createFileMatcher } from '@superfunctions/project/files';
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
  const matchers = new Map<string, ReturnType<typeof createFileMatcher>>();

  function matches(cwd: string, patterns: string[], file: string) {
    const key = JSON.stringify([cwd, patterns]);
    let matcher = matchers.get(key);
    if (!matcher) {
      matcher = createFileMatcher(cwd, patterns);
      matchers.set(key, matcher);
    }
    return matcher(file);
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

  function adoptionFor(ancestors: typeof scopes, file: string, fn: string, ignoreAdoptionPaths = false) {
    let hasEntry = false;
    let matchesAdoption = false;
    let inScope = true;
    for (const { scope, config } of ancestors) {
      if (Object.hasOwn(config.decline ?? {}, fn)) return { declined: true, adopted: false, inScope: false };
      const entry = Object.hasOwn(scope.adoption, fn) ? scope.adoption[fn] : undefined;
      const scopePaths = config.scopes && Object.hasOwn(config.scopes, fn) ? config.scopes[fn] : entry?.scopePaths;
      if (entry) {
        hasEntry = true;
        matchesAdoption ||= ignoreAdoptionPaths || !entry.paths || matches(scope.cwd, entry.paths, file);
      }
      if (!ignoreAdoptionPaths && scopePaths && !matches(scope.cwd, scopePaths, file)) inScope = false;
    }
    if (hasEntry && !matchesAdoption) inScope = false;
    return { declined: false, adopted: matchesAdoption && inScope, inScope };
  }

  function isAdopted(file: string, fn: string, { ignoreAdoptionPaths = false } = {}): boolean {
    const ancestors = scopes.filter(({ scope }) => contains(scope.cwd, file));
    return adoptionFor(ancestors, file, fn, ignoreAdoptionPaths).adopted;
  }

  function forFile(file: string, { ignoreAdoptionPaths = false } = {}) {
    const ancestors = scopes.filter(({ scope }) => contains(scope.cwd, file));
    const severities = new Map<string, LintSeverity | undefined>();

    function hasProjectAdoptionDecision(fn: string): boolean {
      return hasAdoptionDecision(file, fn) || ancestors.some(({ scope, config }) => (
        Object.hasOwn(config.scopes ?? {}, fn) ||
        (Object.hasOwn(scope.adoption, fn) && scope.adoption[fn].sources.some(source => source !== 'dependency'))
      ));
    }

    function evaluate(rule: string, fn?: string, fallback?: LintSeverity, defaultSeverity?: Exclude<LintSeverity, 'off'>): LintSeverity | undefined {
      const adoption = fn ? adoptionFor(ancestors, file, fn, ignoreAdoptionPaths) : undefined;
      if (adoption?.declined) return 'off';
      for (const { scope, config } of ancestors) {
        const allow = config.allow && Object.hasOwn(config.allow, rule) ? config.allow[rule] : undefined;
        const adapterPaths = fn === 'db' || fn === 'filefn' ? config.adapterDirs?.flatMap(directoryGlobs) : undefined;
        for (const patterns of [allow, adapterPaths]) {
          if (patterns && matches(scope.cwd, patterns, file)) return 'off';
        }
        for (const exception of config.exceptions ?? []) {
          if (exception.rule === rule && (!exception.expires || exception.expires >= today) &&
              matches(scope.cwd, exception.paths, file)) return 'off';
        }
      }
      for (const { config } of ancestors) {
        if (config.rules && Object.hasOwn(config.rules, rule)) return config.rules[rule];
      }
      if (adoption?.inScope === false) return 'info';
      if (defaultSeverity !== undefined && (!fn || !hasProjectAdoptionDecision(fn))) return defaultSeverity;
      if (fallback === 'info' || fallback === 'warn') return fallback;
      return adoption ? (adoption.adopted ? 'error' : 'info') : fallback;
    }

    return (rule: string, fn?: string, fallback?: LintSeverity, packDefault?: unknown) => {
      const defaultSeverity = packDefault === 'info' || packDefault === 'warn' || packDefault === 'error' ? packDefault : undefined;
      const key = JSON.stringify([rule, fn, fallback, defaultSeverity]);
      if (!severities.has(key)) severities.set(key, evaluate(rule, fn, fallback, defaultSeverity));
      return severities.get(key);
    };
  }

  function versionLagForFile(file: string, name: string) {
    const settings = scopes.filter(({ scope }) => contains(scope.cwd, file));
    const configured = settings.some(({ config }) => config.versionLag !== undefined);
    const maxMinorsBehind = settings.find(({ config }) => config.versionLag?.maxMinorsBehind !== undefined)
      ?.config.versionLag?.maxMinorsBehind;
    const ignored = settings.some(({ scope, config }) => config.versionLag?.ignore &&
      matches(scope.cwd, config.versionLag.ignore, join(scope.cwd, name)));
    return { configured, maxMinorsBehind, ignored };
  }

  const ratchet = scopes.find(({ scope }) => scope.cwd === project.cwd)?.config.ratchet;
  return { functions, expired, forFile, hasAdoptionDecision, versionLagForFile, isAdopted, ratchet };
}
