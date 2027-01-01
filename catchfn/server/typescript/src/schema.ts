import type { TableSchema } from '@superfunctions/db';

export const DEFAULT_REPORT_TABLE = 'catchfn_bugs';

/** The report table, which the TypeScript and the Python server share. */
export function getCatchFnSchema(tableName = DEFAULT_REPORT_TABLE): Record<string, TableSchema> {
  if (!/^[A-Za-z_][A-Za-z0-9_]{0,62}$/.test(tableName)) throw new TypeError('Invalid table name');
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
        payload: { type: 'json', jsonStorageType: 'json-text', required: true },
      },
      indexes: [
        { name: `${tableName}_app_time`, fields: ['app', 'timestamp'] },
        { name: `${tableName}_app_severity`, fields: ['app', 'severity'] },
        { name: `${tableName}_session`, fields: ['sessionId'] },
        { name: `${tableName}_replay`, fields: ['replayId'] },
        { name: `${tableName}_issue`, fields: ['issueId'] },
      ],
    },
  };
}
