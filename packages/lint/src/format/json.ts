import type { Finding } from '../run.js';

export function formatJson(findings: Finding[]): string {
  return `${JSON.stringify({ schemaVersion: 1, findings }, null, 2)}\n`;
}
