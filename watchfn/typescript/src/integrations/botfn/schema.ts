import type { TableSchema } from "@superfunctions/db";

/** Delivery state, one row per report. */
export const BUG_ISSUES_TABLE = "watchfn_bug_issues";
/** Report envelopes as JSON text, written in the same transaction as their issue row. */
export const BUG_REPORTS_TABLE = "watchfn_bug_reports";

/** The two tables delivery needs. The host migrates them before it accepts reports. */
export function getSchema(): { version: number; schemas: TableSchema[] } {
  return {
    version: 1,
    schemas: [
      {
        modelName: BUG_REPORTS_TABLE,
        fields: {
          id: { type: "string", required: true, unique: true },
          payload: { type: "string", required: true },
          receivedAt: { type: "number", required: true },
        },
      },
      {
        modelName: BUG_ISSUES_TABLE,
        fields: {
          id: { type: "string", required: true, unique: true },
          namespace: { type: "string", required: true },
          app: { type: "string", required: true },
          reportId: { type: "string", required: true },
          fingerprint: { type: "string", required: true },
          eventId: { type: "string", required: true },
          routeKey: { type: "string", required: true },
          target: { type: "string", required: true },
          project: { type: "string", required: true },
          state: { type: "string", required: true },
          revision: { type: "number", required: true },
          attempts: { type: "number", required: true },
          leaseToken: { type: "string" },
          leaseExpiresAt: { type: "number", required: true },
          createdAt: { type: "number", required: true },
          updatedAt: { type: "number", required: true },
          issueId: { type: "string" },
          issueUrl: { type: "string" },
          failure: { type: "string" },
        },
        indexes: [{ name: "watchfn_bug_issues_queue", fields: ["namespace", "state", "id"] }],
      },
    ],
  };
}
