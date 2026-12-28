import type { FieldSchema, TableSchema } from "@superfunctions/db";
import { SQLITE_EVENTS_TABLE } from "./sqlite.js";

/** Epoch milliseconds, stored as INTEGER. `bigint` because they do not fit the 32-bit column that `number` stands for. */
const time: FieldSchema = { type: "bigint", required: true };

/**
 * Describes the table of `createSqliteStorage` for tools and apps, without a database.
 * `SQLITE_SCHEMA`, which `open()` applies, stays the source of truth: do not create the table from this description.
 */
export function getSchema(): { version: number; schemas: TableSchema[] } {
  return {
    version: 1,
    schemas: [
      {
        modelName: SQLITE_EVENTS_TABLE,
        fields: {
          // Really INTEGER PRIMARY KEY AUTOINCREMENT: SQLite counts it up by itself, which this form cannot say.
          seq: { type: "number", required: true, unique: true },
          id: { type: "string", required: true, unique: true },
          type: { type: "string", required: true },
          ts: time,
          received_at: time,
          // JSON in TEXT columns.
          attributes: { type: "json", required: true, jsonStorageType: "json-text" },
          data: { type: "json", required: false, jsonStorageType: "json-text" },
        },
        indexes: [
          { name: `${SQLITE_EVENTS_TABLE}_ts`, fields: ["ts", "seq"] },
          { name: `${SQLITE_EVENTS_TABLE}_type_ts`, fields: ["type", "ts", "seq"] },
        ],
      },
    ],
  };
}
