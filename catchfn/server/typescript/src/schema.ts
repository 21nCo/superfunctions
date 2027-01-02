import { createHash } from 'node:crypto';
import type { TableSchema } from '@superfunctions/db';

export const DEFAULT_REPORT_TABLE = 'catchfn_bugs';

/** The report table, which the TypeScript and the Python server share. */
export function getCatchFnSchema(tableName = DEFAULT_REPORT_TABLE): Record<string, TableSchema> {
  if (!/^[A-Za-z_][A-Za-z0-9_]{0,62}$/.test(tableName)) throw new TypeError('Invalid table name');
  // PostgreSQL cuts names after 63 bytes, which would drop the endings that tell the indexes apart.
  const prefix = tableName.length <= 50
    ? tableName
    : `${tableName.slice(0, 41)}_${createHash('sha256').update(tableName).digest('hex').slice(0, 8)}`;
  // A plain number column is 32 bits wide in the generated migrations.
  const epochMilliseconds = {
    type: 'datetime',
    required: true,
    dateValueType: 'epoch-ms',
    dateStorageType: 'epoch-ms-bigint',
  } as const;
  return {
    [tableName]: {
      modelName: tableName,
      fields: {
        id: { type: 'string', required: true, unique: true },
        app: { type: 'string', required: true },
        timestamp: { ...epochMilliseconds },
        receivedAt: { ...epochMilliseconds },
        severity: { type: 'string', required: true },
        tags: { type: 'string', required: true },
        sessionId: { type: 'string' },
        replayId: { type: 'string' },
        issueId: { type: 'string' },
        // JSON as text, as the Python server stores it: a JSONB column would refuse a NUL in a report.
        payload: { type: 'string', required: true },
      },
      indexes: [
        { name: `${prefix}_app_time`, fields: ['app', 'timestamp'] },
        { name: `${prefix}_app_severity`, fields: ['app', 'severity'] },
        { name: `${prefix}_session`, fields: ['sessionId'] },
        { name: `${prefix}_replay`, fields: ['replayId'] },
        { name: `${prefix}_issue`, fields: ['issueId'] },
      ],
    },
  };
}
