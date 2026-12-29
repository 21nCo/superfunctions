import type { FieldSchema } from "@superfunctions/db";
import { serializeReportJson, type BugReport } from "../../core/bug-report.js";

// MySQL TEXT stores up to 65,535 bytes. Even ASCII can take four bytes per
// character under utf32. Six chunks hold a base64-encoded 64 KiB report plus
// its provider, project, issue ID and verified URL (at most 4,096 characters).
const CHUNK_LENGTH = Math.floor(65_535 / 4);
const columns = ["payload", "payloadOverflow", "payloadOverflow2", "payloadOverflow3", "payloadOverflow4", "payloadOverflow5"] as const;
export type StoredEnvelope = Record<(typeof columns)[number], string | null>;

export const payloadFields = Object.fromEntries(
  columns.map((column, index) => [column, { type: "string", required: index === 0 } satisfies FieldSchema]),
);

const encode = (json: string): string => Buffer.from(json).toString("base64");
const decode = (stored: string): string => Buffer.from(stored, "base64").toString("utf8");

export function encodeEnvelope(report: BugReport): StoredEnvelope {
  const payload = encode(serializeReportJson(report));
  if (payload.length > columns.length * CHUNK_LENGTH) throw new Error("Bug report cannot fit in delivery storage");
  return Object.fromEntries(
    columns.map((column, index) => [column, payload.slice(index * CHUNK_LENGTH, (index + 1) * CHUNK_LENGTH) || null]),
  ) as StoredEnvelope;
}

export function decodeEnvelope(row: StoredEnvelope): BugReport {
  return JSON.parse(decode(columns.map((column) => row[column]).join("")));
}

// App names and report IDs appear in issue status and must survive conversion
// to a database character set that cannot represent the original strings.
export const encodeIdentity = (value: string): string => encode(JSON.stringify(value));
export const decodeIdentity = (value: string): string => JSON.parse(decode(value));
