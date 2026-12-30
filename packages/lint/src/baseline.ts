import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import type { RegistryOptions } from '@superfunctions/project';
import { changedSince } from './changed.js';
import { coverIncreases, isIssueKey, parseAdoptionExceptions, readExceptionText } from './exceptions.js';
import { fingerprint } from './fingerprint.js';
import { UNKNOWN_VERSION_LAG_RULE, VERSION_LAG_RULE } from './lag.js';
import { ENGINE_VERSION } from './pack.js';
import { runLintWithVersionLag, type Finding, type LintOptions } from './run.js';
import { contains, createPolicy } from './severity.js';

export const DEFAULT_BASELINE = '.superfunctions/lint-baseline.json';

interface Identity {
  file: string;
  rule: string;
  fingerprint: string;
}

interface Count {
  count: number;
  issue?: string;
  at?: string;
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
        const { count, issue, at } = entry;
        const identity = { file, rule, fingerprint };
        if (issue === undefined && at === undefined) entries.push({ ...identity, count });
        else if (typeof issue === 'string' && isIssueKey(issue) && isTimestamp(at)) {
          entries.push({ ...identity, count, issue, at });
        } else throw new Error(`Expected an issue key and timestamp for ${JSON.stringify([file, rule, fingerprint])}.`);
      }
    }
  }
  return entries;
}

async function readBaseline(file: string, atBase?: (file: string) => Promise<string | undefined>) {
  try {
    const source = atBase ? await atBase(file) : await readFile(file, 'utf8');
    const entries = source === undefined ? [] : parseBaseline(source);
    return new Map(entries.map(entry => [key(entry), entry]));
  } catch (cause) {
    if (!atBase && (cause as NodeJS.ErrnoException).code === 'ENOENT') return new Map<string, BaselineEntry>();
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

function countFindings(findings: Finding[]) {
  const counts = new Map<string, BaselineEntry & { fn?: string }>();
  for (const { file, rule, fingerprint, fn, severity } of findings) {
    if (severity === 'off') continue;
    const identity = { file, rule, fingerprint };
    const id = key(identity);
    const entry = counts.get(id);
    if (entry) entry.count++;
    else counts.set(id, { ...identity, count: 1, fn });
  }
  return counts;
}

/** Compare the engine's findings to the shared baseline for command runners. */
export async function runLintRatchet(options: LintOptions, flags: RatchetOptions = {}, registry?: RegistryOptions) {
  const { project } = options;
  const { cwd } = project;
  const at = new Date().toISOString();
  const policy = createPolicy(project, at.slice(0, 10));
  const mode = flags.ratchet ?? policy.ratchet?.scope ?? 'adopted';
  const file = resolve(cwd, flags.baseline ?? policy.ratchet?.baseline ?? DEFAULT_BASELINE);
  const [changed, exceptionText] = await Promise.all([
    flags.changedSince === undefined ? undefined : changedSince(cwd, flags.changedSince),
    readExceptionText(cwd, flags.exceptionText),
  ]);
  // A change under review cannot raise its own allowance. Updates still modify the local baseline.
  const atBase = changed && !flags.updateBaseline && contains(changed.repository, file)
    ? changed.readBaseFile : undefined;
  const [previous, proposed] = await Promise.all([
    readBaseline(file, atBase),
    atBase ? readBaseline(file) : undefined,
  ]);
  const findings = await runLintWithVersionLag(options, registry, changed?.files);
  const counts = countFindings(findings);
  const inconclusive = new Set<string>();
  for (const finding of findings) {
    if (finding.pack !== 'superfunctions' || finding.rule !== UNKNOWN_VERSION_LAG_RULE) continue;
    const { file, fn, match } = finding;
    const severity = policy.forFile(resolve(cwd, file), { ignoreAdoptionPaths: true });
    if (severity(VERSION_LAG_RULE, fn, 'warn') === 'off') continue;
    inconclusive.add(key({ file, rule: VERSION_LAG_RULE, fingerprint: fingerprint(VERSION_LAG_RULE, file, match) }));
  }
  const increases: BaselineIncrease[] = [];
  const blocking = new Set<BaselineIncrease>();
  const updated = new Map(previous);
  let shrinkBy = 0;
  for (const [id, entry] of previous) {
    if (inconclusive.has(id) || (changed && !changed.files.has(entry.file))) continue;
    const count = counts.get(id)?.count ?? 0;
    if (count >= entry.count) continue;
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
  for (const [id, entry] of counts) {
    const { file, rule, fingerprint, count: after, fn } = entry;
    const before = previous.get(id)?.count ?? 0;
    if (after <= before) continue;
    const increase = { file, rule, fingerprint, before, after };
    increases.push(increase);
    const ignoreAdoptionPaths = rule === VERSION_LAG_RULE || rule === UNKNOWN_VERSION_LAG_RULE;
    if (raised.has(id) || mode === 'all' ||
        (fn && policy.isAdopted(resolve(cwd, file), fn, { ignoreAdoptionPaths }))) blocking.add(increase);
    if (approvedIssue) updated.set(id, { file, rule, fingerprint, count: after, issue: approvedIssue, at });
  }
  const exceptions = parseAdoptionExceptions(`${changed?.messages ?? ''}\n${exceptionText}`);
  const coverage = coverIncreases(increases, exceptions);
  for (const { increases: covered } of coverage) {
    for (const increase of covered) blocking.delete(increase);
  }
  const refused = flags.updateBaseline && !approvedIssue ? increases : [];
  const didUpdate = Boolean(flags.updateBaseline && (shrinkBy > 0 || (approvedIssue && increases.length > 0)));
  if (didUpdate) await writeBaseline(file, updated.values(), at);
  const uncovered = [...blocking];
  const exitCode = refused.length || (uncovered.length && !(flags.updateBaseline && approvedIssue)) ? 1 : 0;
  return { findings, increases, uncovered, refused, coverage, shrinkBy, didUpdate, exitCode } as const;
}
