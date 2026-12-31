import type { Finding } from '../run.js';

/** Findings under the path of their file, then a count. */
export function formatText(findings: Finding[]): string {
  const visible = findings.filter(({ severity }) => severity !== 'off');
  const lines = visible.flatMap(({ file, line, column, rule, message, severity }, index) => [
    ...(file === visible[index - 1]?.file ? [] : [file]),
    `  ${line}:${column}  ${rule}  ${severity ? severity + ': ' : ''}${message}`,
  ]);
  return [...lines, `${visible.length} ${visible.length === 1 ? 'finding' : 'findings'}`, ''].join('\n');
}
