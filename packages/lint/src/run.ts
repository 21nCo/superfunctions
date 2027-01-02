import { realpath } from 'node:fs/promises';
import { platform } from 'node:os';
import { extname, join, relative } from 'node:path';
import { inferAdoption, type LintSeverity, type RegistryOptions } from '@superfunctions/project';
import { DEFAULT_EXCLUDE, readProjectSourceFile } from '@superfunctions/project/files';
import { loadSource } from '@superfunctions/project/source';
import { readDirectives } from './directives.js';
import { BUILT_IN_FACETS, readFile } from './facets.js';
import { fingerprint } from './fingerprint.js';
import { markClassified } from './format/json.js';
import { checkVersionLag, type LagEvidence } from './lag.js';
import { compile } from './match.js';
import { declares, ENGINE_VERSION, satisfies, type CheckContext, type LintProject, type Pack, type Rule, type Suggestion } from './pack.js';
import { contains, createPolicy, relativePath } from './severity.js';
import { checkSupply, SUPPLY_RULES, type SupplyFinding } from './supply.js';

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
  suggestion?: Suggestion;
  severity?: LintSeverity;
  fn?: string;
}

export interface LintOptions {
  project: LintProject;
  packs?: Pack[];
  includeTests?: boolean;
  /** Include the dependency-only adoption notes in generic pack runs. Function lint and supply-only runs include them by default. */
  includeAdoptionNotes?: boolean;
}

const SOURCE_EXTENSIONS = new Set(['ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'svelte', 'vue', 'astro', 'sql']);
const PATTERNS = [`**/*.{${[...SOURCE_EXTENSIONS].join(',')}}`];
const OUTPUT = DEFAULT_EXCLUDE.filter(pattern => !/test|spec|mock/.test(pattern));
const DIRECTIVE_RULE = 'superfunctions/disable-needs-issue';
const STALE_EXCEPTION_RULE = 'superfunctions/stale-exception';

function prepare(pack: Pack, rule: Rule) {
  if (rule.check !== undefined && typeof rule.check !== 'function') throw new Error(`Pack ${pack.id} rule ${rule.id} needs a callable check`);
  if (!rule.match && !rule.check) throw new Error(`Rule ${rule.id} has neither match nor check`);
  try {
    if (rule.appliesWhen) satisfies([0, 0, 0], rule.appliesWhen.range);
    return { pack, rule, test: rule.match && compile(rule.match) };
  } catch (cause) {
    throw new Error(`Rule ${rule.id} is invalid. ${(cause as Error).message}`, { cause });
  }
}

/** Runs packs and supply rules in file and line order. Set lint.versionLag to enable npm lookups. */
export function runLint(options: LintOptions): Promise<Finding[]> {
  return runLintWithVersionLag(options);
}

/** Command runners pass registry options to enable version lag even without a project setting. */
export async function runLintWithVersionLag(options: LintOptions, registryOptions?: RegistryOptions): Promise<Finding[]> {
  return (await scanLint(options, registryOptions)).findings;
}

/** Keep scan coverage separate from findings so an update can tell skipped debt from cleared debt. */
export async function scanLint({ project, packs = [], includeTests = false, includeAdoptionNotes }: LintOptions,
  registryOptions?: RegistryOptions, onlyFiles?: ReadonlySet<string>) {
  const host = platform();
  if (host !== 'linux' && host !== 'darwin') throw new Error('Superfunctions lint currently runs only on macOS and Linux.');
  for (const { id, engine } of packs) {
    if (!satisfies(ENGINE_VERSION.split('.').map(Number), engine)) {
      throw new Error(`Pack ${id} needs lint engine ${engine}, and this is ${ENGINE_VERSION}`);
    }
  }
  const extensions = [...new Set(packs.flatMap(pack => pack.fileExtensions ?? []))];
  for (const extension of extensions) {
    if (!/^[a-z0-9]+$/.test(extension)) throw new Error(`Invalid pack file extension: ${extension}`);
  }
  const extraExtensions = extensions.filter(extension => !SOURCE_EXTENSIONS.has(extension));
  const sourcePatterns = [...PATTERNS, ...extraExtensions.map(extension => `**/*.${extension}`)];
  const today = new Date().toISOString().slice(0, 10);
  const policy = createPolicy(project, today);
  const packFunctions = new Map<string, string>();
  for (const pack of packs) {
    const { id, fn } = pack;
    if (fn || policy.functions.has(id)) {
      packFunctions.set(id, fn ?? id);
      continue;
    }
    const { adoption } = await inferAdoption({ cwd: project.cwd,
      dependencies: [{ name: id, section: 'dependencies', source: { kind: 'npm', spec: '*', range: '*' } }],
    });
    if (Object.hasOwn(adoption, id)) packFunctions.set(id, id);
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
  const lagEvidence = new Map<Finding, LagEvidence>();
  const scannedSources = new Map<string, Set<string>>();
  const root = await realpath(project.cwd);
  // Only directly inside a scope, because a route such as `app/tests` is not a test.
  const tests = project.scopes.flatMap(({ cwd }) => ['test', 'tests'].map(name => join(relative(project.cwd, cwd), name, '**')));
  let files: Promise<string[]> | undefined;
  let installFiles: Promise<string[]> | undefined;
  const sourcePaths = () => files ??= project.walkFiles({ patterns: sourcePatterns, exclude: includeTests ? OUTPUT : [...DEFAULT_EXCLUDE, ...tests] });
  // Path-scoped adoption applies even where a run skips source checks for tests.
  const installPaths = () => includeTests && extraExtensions.length === 0 ? sourcePaths() :
    installFiles ??= project.walkFiles({ patterns: PATTERNS, exclude: OUTPUT });

  const notes = includeAdoptionNotes ?? (packs.length === 0 || packFunctions.size > 0);
  const sourceRules = new Set([DIRECTIVE_RULE, ...rulePacks.keys()]);
  const projectRules = new Set<string>([STALE_EXCEPTION_RULE, ...Object.values(SUPPLY_RULES)]);
  if (!notes) projectRules.delete(SUPPLY_RULES.dependencyAdoption);
  const supply = await checkSupply(project, notes, policy, root, installPaths);
  const versionLag = await checkVersionLag(supply.versionCandidates, policy, registryOptions);
  const diagnostics: (SupplyFinding & Partial<LagEvidence>)[] = [...supply.findings, ...versionLag.findings];
  for (const diagnostic of diagnostics) {
    const { rule, file, fn, severity, message, match, severityResolved, dependency, registryUnavailable } = diagnostic;
    const path = relativePath(project.cwd, file);
    const configured = severityResolved ? severity : policy.forFile(file)(rule, fn, severity);
    const key = JSON.stringify([rule, path, 0, match]);
    const finding: Finding = { rule, pack: 'superfunctions', file: path, line: 1, column: 1, match, message,
      fingerprint: fingerprint(rule, path, match), severity: configured, ...(fn && { fn }),
    };
    if (dependency !== undefined) lagEvidence.set(finding, { dependency, registryUnavailable });
    findings.set(key, finding);
  }
  for (const { scope, exception } of policy.expired) {
    const rule = STALE_EXCEPTION_RULE;
    const absolute = scope.configPath ?? join(scope.cwd, 'package.json');
    const file = relativePath(project.cwd, absolute);
    const severity = policy.forFile(absolute)(rule, undefined, 'warn');
    const match = `${exception.rule} (${exception.issue}): ${exception.paths.join(', ')}`;
    findings.set(JSON.stringify([rule, file, 0, match]), {
      rule, pack: 'superfunctions', file, line: 1, column: 1, match, severity,
      message: `Exception for ${exception.rule} (${exception.issue}) expired on ${exception.expires}.`,
      fingerprint: fingerprint(rule, file, match),
    });
  }

  for (const absolute of (await sourcePaths()).sort()) {
    const path = relativePath(project.cwd, absolute);
    const extension = extname(path).slice(1);
    const additional = extraExtensions.includes(extension);
    if (onlyFiles && !onlyFiles.has(path)) continue;
    const source = await readProjectSourceFile(absolute, root);
    if (source === undefined) continue;
    const checkedRules = new Set([DIRECTIVE_RULE]);
    scannedSources.set(path, checkedRules);
    const file = readFile(path, source, facets, typescript);
    const scopes = project.scopes.filter(({ cwd }) => contains(cwd, absolute));
    const severityFor = policy.forFile(absolute);
    const { disabled, invalid } = readDirectives(file, typescript);

    const report = (rule: string, pack: string, { match, index, message, suggestion, fn }: {
      match: string; index: number; message: string; suggestion?: Suggestion; fn?: string;
    }): Finding => {
      const before = source.slice(0, index);
      const line = before.split('\n').length;
      const finding: Finding = {
        rule, pack, file: path, line, column: index - before.lastIndexOf('\n'), message, match,
        fingerprint: fingerprint(rule, path, match), ...(suggestion !== undefined && { suggestion }), ...(fn && { fn }),
      };
      findings.set(JSON.stringify([rule, path, index, match]), finding);
      return finding;
    };

    if (invalid.length) {
      const rule = DIRECTIVE_RULE;
      const severity = severityFor(rule, undefined, 'error');
      for (const invalidDirective of invalid) {
        report(rule, 'superfunctions', {
          ...invalidDirective, message: 'Supply an issue key after -- to disable a rule on the next line.',
        }).severity = severity;
      }
    }
    for (const { pack, rule, test } of rules) {
      if (additional && !pack.fileExtensions?.includes(extension)) continue;
      const { appliesWhen } = rule;
      if (appliesWhen && !scopes.some(scope => scope.dependencies.some(item => declares(item, appliesWhen)))) continue;
      checkedRules.add(rule.id);
      const fn = packFunctions.get(pack.id);
      const emit: CheckContext['report'] = ({ match, index, message = rule.message, suggestion, defaultSeverity }) => {
        const finding = report(rule.id, pack.id, { match, index, message, suggestion, fn });
        const severity = disabled.get(finding.line)?.has(rule.id) ? 'off' : severityFor(rule.id, fn, undefined, defaultSeverity);
        if (severity !== undefined) finding.severity = severity;
      };
      const result = test?.(file);
      // A rule of `not` alone matches the file as a whole.
      if (result) for (const { value, index } of result.found.length > 0 ? result.found : [{ value: '', index: 0 }]) emit({ match: value, index });
      await rule.check?.(file, { project, report: emit });
    }
  }
  const order = (a: string | number, b: string | number) => a < b ? -1 : a > b ? 1 : 0;
  const result = [...findings.values()].filter(({ file }) => !onlyFiles || onlyFiles.has(file))
    .sort((a, b) => order(a.file, b.file) || a.line - b.line || a.column - b.column ||
    order(a.rule, b.rule) || order(a.match, b.match));
  if (packs.length === 0 || packFunctions.size > 0 || notes || versionLag.checked) markClassified(result);
  return { findings: result, scannedSources, sourceRules, projectRules, lagEvidence, unidentified: supply.unidentified };
}
