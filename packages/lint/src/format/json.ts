import type { Finding } from '../run.js';

const cleanClassifiedRuns = new WeakSet<Finding[]>();

export function markClassified(findings: Finding[]): void {
  if (findings.length === 0) cleanClassifiedRuns.add(findings);
}

/** Pass includeCounts for a report that always includes a severity summary, even when clean. */
export function formatJson(findings: Finding[], { includeCounts = false }: { includeCounts?: boolean } = {}): string {
  // Keep the engine-only shape for callers that supply only unclassified rules.
  if (!includeCounts && !cleanClassifiedRuns.has(findings) && findings.every(finding => finding.severity === undefined)) {
    return `${JSON.stringify({ schemaVersion: 1, findings }, null, 2)}\n`;
  }

  const bySeverity = { error: 0, warn: 0, info: 0, off: 0 };
  const byRule = new Map<string, number>();
  const byFunction = new Map<string, number>();
  function increment(counts: Map<string, number>, key: string) {
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  for (const { severity, rule, fn } of findings) {
    bySeverity[severity ?? 'info']++;
    increment(byRule, rule);
    if (fn) increment(byFunction, fn);
  }
  return `${JSON.stringify({
    schemaVersion: 1,
    findings: findings.filter(({ severity }) => severity !== 'off'),
    counts: { bySeverity, byRule: Object.fromEntries(byRule), byFunction: Object.fromEntries(byFunction) },
  }, null, 2)}\n`;
}
