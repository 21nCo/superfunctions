import { readFile, realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import { readProjectSourceFile } from '@superfunctions/project/files';
import type { BaselineIncrease } from './baseline.js';
import { resolveProjectPath } from './changed.js';

const ISSUE_KEY = /^[A-Z][A-Z0-9]+-\d+$/;

export function isIssueKey(value: string | undefined): value is string {
  return value !== undefined && value.trim() === value && ISSUE_KEY.test(value);
}

interface AdoptionException {
  issue: string;
  /** Omitted for a repository-wide exception. */
  rules?: Set<string>;
}

export interface ExceptionCoverage {
  issue: string;
  increases: BaselineIncrease[];
}

export function parseAdoptionExceptions(text: string): AdoptionException[] {
  const exceptions = new Map<string, AdoptionException>();
  for (const line of text.split(/\r?\n/)) {
    const match = /^adoption-exception:[ \t]+([^ \t]+)(?:[ \t]+(.+))?$/.exec(line.trimEnd());
    if (!match || !isIssueKey(match[1])) continue;
    const [, issue, ruleList] = match;
    const existing = exceptions.get(issue);
    if (ruleList === undefined) exceptions.set(issue, { issue });
    else if (!existing) exceptions.set(issue, { issue, rules: new Set(ruleList.split(/[ \t]+/)) });
    else if (existing.rules) for (const rule of ruleList.split(/[ \t]+/)) existing.rules.add(rule);
  }
  return [...exceptions.values()];
}

/** An explicit text file takes precedence over the CI event. */
export async function readExceptionText(cwd: string, file?: string, eventPath = process.env.GITHUB_EVENT_PATH): Promise<string> {
  if (file !== undefined) {
    const path = resolveProjectPath(cwd, file, 'exception text');
    const text = await readProjectSourceFile(path, await realpath(cwd));
    if (text === undefined) throw new Error('The exception text must resolve to a regular file within the project directory.');
    return text;
  }
  if (!eventPath) return '';
  const event = JSON.parse(await readFile(resolve(cwd, eventPath), 'utf8')) as { pull_request?: { body?: unknown } } | null;
  const body = event?.pull_request?.body;
  return typeof body === 'string' ? body : '';
}

export function coverIncreases(increases: BaselineIncrease[], exceptions: AdoptionException[]): ExceptionCoverage[] {
  return exceptions.map(({ issue, rules }) => ({
    issue,
    increases: rules ? increases.filter(({ rule }) => rules.has(rule)) : increases,
  })).filter(coverage => coverage.increases.length > 0);
}

export function formatExceptionCoverage(coverage: ExceptionCoverage[]): string {
  const lines = coverage.flatMap(({ issue, increases }) => [
    `Adoption exception ${issue}`,
    ...increases.map(({ file, rule, fingerprint, before, after }) =>
      `  ${JSON.stringify(file)}  ${rule}  ${fingerprint}  ${before} -> ${after}`),
  ]);
  return lines.length ? `${lines.join('\n')}\n` : '';
}
