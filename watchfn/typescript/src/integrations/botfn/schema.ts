import type { FieldSchema, TableSchema } from "@superfunctions/db";

/** Delivery state, one row per report. */
export const BUG_ISSUES_TABLE = "watchfn_bug_issues";
/** Report envelopes as JSON text, written in the same transaction as their issue row. */
export const BUG_REPORTS_TABLE = "watchfn_bug_reports";

/** Epoch milliseconds. `number` would become a 32-bit column on Postgres and MySQL, which cannot hold them. */
const time: FieldSchema = { type: "date", dateValueType: "epoch-ms", dateStorageType: "epoch-ms-bigint", required: true };

/** The two tables delivery needs. MySQL needs a `maxLength` on every key column. The host migrates them before it accepts reports. */
export function getSchema(): { version: number; schemas: TableSchema[] } {
  return {
    version: 1,
    schemas: [
      {
        modelName: BUG_REPORTS_TABLE,
        fields: {
          id: { type: "string", required: true, unique: true, maxLength: 80 },
          payload: { type: "string", required: true },
          receivedAt: time,
        },
      },
      {
        modelName: BUG_ISSUES_TABLE,
        fields: {
          id: { type: "string", required: true, unique: true, maxLength: 80 },
          namespace: { type: "string", required: true, maxLength: 128 },
          app: { type: "string", required: true },
          reportId: { type: "string", required: true },
          fingerprint: { type: "string", required: true },
          eventId: { type: "string", required: true },
          routeKey: { type: "string", required: true },
          target: { type: "string", required: true },
          project: { type: "string", required: true },
          state: { type: "string", required: true, maxLength: 32 },
          revision: { type: "number", required: true },
          attempts: { type: "number", required: true },
          leaseToken: { type: "string" },
          leaseExpiresAt: time,
          createdAt: time,
          updatedAt: time,
          issueId: { type: "string" },
          issueUrl: { type: "string" },
          failure: { type: "string" },
        },
        indexes: [{ name: "watchfn_bug_issues_queue", fields: ["namespace", "state", "id"] }],
      },
    ],
  };
}

/**
 * The schema the store reads and writes with. It leaves times as the driver returns them,
 * because Postgres drivers return 64-bit integers as text, which the `date` codec refuses.
 */
export function getRuntimeSchema(): { version: number; schemas: TableSchema[] } {
  const { version, schemas } = getSchema();
  const plain = (field: FieldSchema): FieldSchema => (field === time ? { type: "number", required: true } : field);
  return {
    version,
    schemas: schemas.map((table) => ({ ...table, fields: Object.fromEntries(Object.entries(table.fields).map(([name, field]) => [name, plain(field)])) })),
  };
}
