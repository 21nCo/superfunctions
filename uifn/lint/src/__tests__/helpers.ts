import type { CheckContext, Entry, LintFile } from '@superfunctions/lint';
import { createUtilityManifest } from '../../../theme-tailwind/src/index';
import { createUifnPack, type UifnPackOptions } from '../index';

export const manifest = createUtilityManifest();

export type Report = Parameters<CheckContext['report']>[0];

/** Runs one rule, or all of them, over class strings without a project. */
export function check(classes: string | Entry[], rule?: string, options: Partial<UifnPackOptions> = {}, source = typeof classes === 'string' ? classes : ''): (Report & { rule: string })[] {
  const entries = typeof classes === 'string' ? [{ value: classes, index: 0 }] : classes;
  const pack = createUifnPack({ manifest, classes: () => entries, ...options });
  const file: LintFile = { path: 'a.tsx', source, text: source, facet: (name) => pack.facets![name](file) };
  const found: (Report & { rule: string })[] = [];
  for (const { id, check } of pack.rules) {
    if (rule !== undefined && id !== `uifn/${rule}`) continue;
    check!(file, { project: {} as CheckContext['project'], report: (problem) => found.push({ rule: id, ...problem }) });
  }
  return found;
}

/** The one finding that a class gives over all rules, as `[rule, replacement, exact]`. */
export function only(value: string, options?: Partial<UifnPackOptions>) {
  const found = check(value, undefined, options);
  if (found.length !== 1) throw new Error(`Expected one finding for ${value}, got ${JSON.stringify(found)}`);
  const [{ rule, suggestion, message }] = found;
  if (typeof suggestion !== 'object') throw new Error(`${value} has no suggestion`);
  if (!message?.includes(suggestion.replacement)) throw new Error(`The message for ${value} does not name ${suggestion.replacement}`);
  return [rule.replace('uifn/', ''), suggestion.replacement, suggestion.exact];
}
