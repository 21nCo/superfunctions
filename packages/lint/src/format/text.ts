import type { Finding } from '../run.js';

/** Findings under the path of their file, then a count. */
export function formatText(findings: Finding[]): string {
  const lines = findings.flatMap(({ file, line, column, rule, message }, index) => [
    ...(file === findings[index - 1]?.file ? [] : [file]),
    `  ${line}:${column}  ${rule}  ${message}`,
  ]);
  return [...lines, `${findings.length} ${findings.length === 1 ? 'finding' : 'findings'}`, ''].join('\n');
}
