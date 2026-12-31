import { randomUUID } from 'node:crypto';
import { mkdir, open, realpath, rename, rm } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import type { RegistryOptions } from '@superfunctions/project';
import { readProjectSourceFile } from '@superfunctions/project/files';
import { changedSince, includeDeletedAliases, missingFile, resolveProjectPath } from './changed.js';
import { coverIncreases, isIssueKey, parseAdoptionExceptions, readExceptionText } from './exceptions.js';
import { UNKNOWN_VERSION_LAG_RULE, VERSION_LAG_RULE } from './lag.js';
import { ENGINE_VERSION } from './pack.js';
import { scanLint, type LintOptions } from './run.js';
import { contains, createPolicy } from './severity.js';
import { SUPPLY_RULES } from './supply.js';

export const DEFAULT_BASELINE = '.superfunctions/lint-baseline.json';
const PACKAGE_RULES = new Set<string>([...Object.values(SUPPLY_RULES), VERSION_LAG_RULE, UNKNOWN_VERSION_LAG_RULE]);

interface Identity {
  file: string;
  rule: string;
  fingerprint: string;
}

interface Count {
  count: number;
  issue?: string;
  at?: string;
  /** Registry package identity for lag diagnostics. */
  dependency?: string;
}

type BaselineEntry = Identity & Count;

export interface BaselineIncrease extends Identity {
  before: number;
  after: number;
}

export interface RatchetOptions {
  baseline?: string;
  updateBaseline?: boolean;
  allowIncrease?: boolean;
  issue?: string;
  changedSince?: string;
  exceptionText?: string;
  ratchet?: 'adopted' | 'all';
}

function key({ file, rule, fingerprint }: Identity): string {
  return JSON.stringify([file, rule, fingerprint]);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isTimestamp(value: unknown): value is string {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value) &&
    Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
}

function parseBaseline(text: string): BaselineEntry[] {
  const data: unknown = JSON.parse(text);
  // A JSON round-trip drops duplicate keys, including keys with different escape spellings.
  const propertyCount = (json: string) => (json.match(/"(?:\\.|[^"\\])*"\s*:?/g) ?? [])
    .filter(token => token.endsWith(':')).length;
  if (propertyCount(text) !== propertyCount(JSON.stringify(data))) throw new Error('Duplicate keys in lint baseline.');
  if (!isObject(data) || data.schemaVersion !== 1 || !isTimestamp(data.generatedAt) ||
      typeof data.engine !== 'string' || !data.engine || !isObject(data.counts)) {
    throw new Error('Expected a schema version 1 lint baseline.');
  }
  const entries: BaselineEntry[] = [];
  for (const [file, rules] of Object.entries(data.counts)) {
    if (!file || !isObject(rules)) throw new Error('Expected counts grouped by file and rule.');
    for (const [rule, fingerprints] of Object.entries(rules)) {
      if (!rule || !isObject(fingerprints)) throw new Error('Expected counts grouped by fingerprint.');
      for (const [fingerprint, entry] of Object.entries(fingerprints)) {
        if (!fingerprint || !isObject(entry) || typeof entry.count !== 'number' ||
            !Number.isSafeInteger(entry.count) || entry.count <= 0) {
          throw new Error(`Expected a positive count for ${JSON.stringify([file, rule, fingerprint])}.`);
        }
        const { count, issue, at, dependency } = entry;
        if (dependency !== undefined && (typeof dependency !== 'string' || !dependency)) {
          throw new Error(`Expected a dependency name for ${JSON.stringify([file, rule, fingerprint])}.`);
        }
        const identity = { file, rule, fingerprint, ...(dependency && { dependency }) };
        if (issue === undefined && at === undefined) entries.push({ ...identity, count });
        else if (typeof issue === 'string' && isIssueKey(issue) && isTimestamp(at)) {
          entries.push({ ...identity, count, issue, at });
        } else throw new Error(`Expected an issue key and timestamp for ${JSON.stringify([file, rule, fingerprint])}.`);
      }
    }
  }
  return entries;
}

async function readBaseline(cwd: string, file: string, atBase?: () => Promise<string | undefined>) {
  try {
    const read = atBase ?? (async () => readProjectSourceFile(file, await realpath(cwd)));
    let source = await read();
    if (source === undefined && !atBase && !await missingFile(file)) {
      // Another update may have just published the first baseline.
      source = await read();
      if (source === undefined) throw new Error('The lint baseline must resolve to a regular file within the project directory.');
    }
    const entries = source === undefined ? [] : parseBaseline(source);
    return new Map(entries.map(entry => [key(entry), entry]));
  } catch (cause) {
    if (cause instanceof SyntaxError) throw new Error(`Could not read lint baseline ${file}. Invalid JSON.`);
    throw new Error(`Could not read lint baseline ${file}. ${(cause as Error).message}`, { cause });
  }
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function serialize(entries: Iterable<BaselineEntry>, generatedAt: string): string {
  const counts: Record<string, Record<string, Record<string, Count>>> = Object.create(null);
  const sorted = [...entries].sort((a, b) =>
    compare(a.file, b.file) || compare(a.rule, b.rule) || compare(a.fingerprint, b.fingerprint));
  for (const { file, rule, fingerprint, ...count } of sorted) {
    const rules = counts[file] ??= Object.create(null);
    const fingerprints = rules[rule] ??= Object.create(null);
    fingerprints[fingerprint] = count;
  }
  return `${JSON.stringify({ schemaVersion: 1, generatedAt, engine: ENGINE_VERSION, counts }, null, 2)}\n`;
}

async function writeBaseline(file: string, entries: Iterable<BaselineEntry>, at: string): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  const temporary = `${file}.${randomUUID()}.tmp`;
  const handle = await open(temporary, 'wx', 0o600);
  try {
    try {
      await handle.writeFile(serialize(entries, at));
    } finally {
      await handle.close();
    }
    await rename(temporary, file);
  } finally {
    await rm(temporary, { force: true });
  }
}

function countFindings({ findings, lagEvidence }: Awaited<ReturnType<typeof scanLint>>) {
  const counts = new Map<string, BaselineEntry & { fn?: string }>();
  const inconclusive = new Map<string, Map<string, boolean>>();
  for (const finding of findings) {
    const { file, rule, fn, severity } = finding;
    const evidence = lagEvidence.get(finding);
    if (rule === UNKNOWN_VERSION_LAG_RULE && evidence) {
      const dependencies = inconclusive.get(file) ?? new Map<string, boolean>();
      dependencies.set(evidence.dependency, Boolean(evidence.registryUnavailable || dependencies.get(evidence.dependency)));
      inconclusive.set(file, dependencies);
      if (evidence.registryUnavailable) {
        if (severity !== 'off') finding.severity = 'warn';
        continue;
      }
    }
    if (severity === 'off') continue;
    const identity = { file, rule, fingerprint: finding.fingerprint };
    const id = key(identity);
    const entry = counts.get(id);
    if (entry) entry.count++;
    else counts.set(id, { ...identity, count: 1, fn, ...(evidence && { dependency: evidence.dependency }) });
  }
  return { counts, inconclusive };
}

/** Compare the engine's findings to the shared baseline for command runners. */
export async function runLintRatchet(options: LintOptions, flags: RatchetOptions = {}, registry?: RegistryOptions) {
  const { project } = options;
  const { cwd } = project;
  const at = new Date().toISOString();
  const policy = createPolicy(project, at.slice(0, 10));
  const mode = flags.ratchet ?? policy.ratchet?.scope ?? 'adopted';
  const file = resolveProjectPath(cwd, flags.baseline ?? policy.ratchet?.baseline ?? DEFAULT_BASELINE, 'lint baseline');
  const [changed, exceptionText] = await Promise.all([
    flags.changedSince === undefined ? undefined : changedSince(cwd, flags.changedSince),
    flags.changedSince === undefined ? '' : readExceptionText(cwd, flags.exceptionText),
  ]);
  // A change under review cannot raise its own allowance. Updates still modify the local baseline.
  const atBase = flags.updateBaseline ? undefined : changed?.baseFile(file);
  const [previous, proposed] = await Promise.all([
    readBaseline(cwd, file, atBase),
    atBase ? readBaseline(cwd, file) : undefined,
  ]);
  if (changed && flags.updateBaseline) {
    await includeDeletedAliases(cwd, changed.files, [...previous.values()].map(entry => entry.file));
  }
  const scan = await scanLint(options, registry, changed?.files);
  const { counts, inconclusive } = countFindings(scan);
  const missing = new Map<string, Promise<boolean>>();
  async function wasChecked({ file, rule, dependency }: BaselineEntry) {
    const absolute = resolve(cwd, file);
    if (rule === VERSION_LAG_RULE || rule === UNKNOWN_VERSION_LAG_RULE) {
      if (registry?.offline) return false;
      for (const [name, unavailable] of inconclusive.get(file) ?? []) {
        if ((!dependency || name === dependency) && (rule === VERSION_LAG_RULE || unavailable)) return false;
      }
      const settings = policy.versionLagForFile(absolute, dependency ?? '');
      return !settings.ignored && (settings.configured || registry !== undefined);
    }
    if (scan.projectRules.has(rule)) return true;
    if (!scan.sourceRules.has(rule)) return false;
    if (scan.scannedSources.has(file)) return true;
    if (!contains(cwd, absolute)) return false;
    const absent = missing.get(file) ?? missingFile(absolute);
    missing.set(file, absent);
    return absent;
  }
  const increases: BaselineIncrease[] = [];
  const blocking = new Set<BaselineIncrease>();
  const updated = new Map(previous);
  const lowerCounts: string[] = [];
  const executableConfigs = project.scopes.filter(({ configPath }) => configPath && !configPath.endsWith('.json'));
  let shrinkBy = 0;
  for (const [id, entry] of previous) {
    if (changed && !changed.files.has(entry.file)) continue;
    const count = counts.get(id)?.count ?? 0;
    if (count >= entry.count || !await wasChecked(entry)) continue;
    if (PACKAGE_RULES.has(entry.rule) || scan.installDependentRules.has(entry.rule) || scan.scannedSources.get(entry.file) ||
        executableConfigs.some(scope => contains(scope.cwd, resolve(cwd, entry.file)))) {
      if (flags.updateBaseline && policy.forFile(resolve(cwd, entry.file))(entry.rule) !== 'off') lowerCounts.push(
        `  ${JSON.stringify(entry.file)}  ${entry.rule}  ${entry.fingerprint}  saved ${entry.count}, found ${count}`);
      continue;
    }
    shrinkBy += entry.count - count;
    if (count > 0) updated.set(id, { ...entry, count });
    else updated.delete(id);
  }
  // A raised allowance needs an exception even if no changed source uses it yet.
  const raised = new Set<string>();
  for (const [id, entry] of proposed ?? []) {
    if (entry.count <= (previous.get(id)?.count ?? 0)) continue;
    raised.add(id);
    const observed = counts.get(id);
    if (!observed || entry.count > observed.count) counts.set(id, { ...entry, fn: observed?.fn });
  }
  const approvedIssue = flags.allowIncrease && isIssueKey(flags.issue) ? flags.issue : undefined;
  const refused: BaselineIncrease[] = [];
  for (const [id, entry] of counts) {
    const { file, rule, fingerprint, count: after, fn, dependency } = entry;
    const atMergeBase = previous.get(id)?.count ?? 0;
    const before = proposed ? Math.min(atMergeBase, proposed.get(id)?.count ?? 0) : atMergeBase;
    if (after <= before) continue;
    const increase = { file, rule, fingerprint, before, after };
    increases.push(increase);
    const ignoreAdoptionPaths = rule === VERSION_LAG_RULE || rule === UNKNOWN_VERSION_LAG_RULE;
    if (raised.has(id) || mode === 'all' ||
        (fn && policy.isAdopted(resolve(cwd, file), fn, { ignoreAdoptionPaths }))) blocking.add(increase);
    if (!flags.updateBaseline) continue;
    if (!approvedIssue) {
      refused.push(increase);
      continue;
    }
    updated.set(id, { file, rule, fingerprint, count: after, issue: approvedIssue, at,
      ...(dependency && { dependency }),
    });
  }
  const exceptions = parseAdoptionExceptions(`${changed?.messages ?? ''}\n${exceptionText}`);
  const coverage = coverIncreases(increases, exceptions);
  for (const { increases: covered } of coverage) {
    for (const increase of covered) blocking.delete(increase);
  }
  const didUpdate = Boolean(flags.updateBaseline && (shrinkBy > 0 || increases.length > refused.length));
  if (didUpdate) await writeBaseline(file, updated.values(), at);
  const updateNotice = lowerCounts.length
    ? ['This run found fewer occurrences than saved for the entries below. You can remove an entry after checking it.',
      ...lowerCounts].join('\n')
    : undefined;
  const uncovered = [...blocking];
  const exitCode = refused.length || (uncovered.length && !(flags.updateBaseline && approvedIssue)) ? 1 : 0;
  return { findings: scan.findings, increases, uncovered, refused, coverage, shrinkBy, didUpdate, exitCode, updateNotice } as const;
}
