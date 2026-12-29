import { createHash } from 'node:crypto';

/** Identifies a finding by rule, file and matched text, so that it survives a move to another line. */
export function fingerprint(rule: string, file: string, match: string): string {
  return createHash('sha256').update(JSON.stringify([rule, file, match.replace(/\s+/g, ' ').trim()])).digest('hex').slice(0, 16);
}
