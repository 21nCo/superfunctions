import { z } from "zod";

// Validate only: the envelope is stored as it was received, not as Zod returns it.
// Check length only after confirming the input is a string, so [] has one type issue.
const requiredText = z.string().trim().pipe(z.string().min(1));
const isoDateTime = z.iso.datetime({ offset: true });
const TIME_ZONE = /(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;

/** Adds the seconds and the offset colon that the accepted short forms leave out. */
function fullDateTime(value: string): string {
  return value.replace(/([+-]\d{2})(\d{2})$/, "$1:$2").replace(/(T\d{2}:\d{2})(Z|[+-]\d{2}:\d{2})$/, "$1:00$2");
}

/** Epoch milliseconds of a report's timestamp. */
export function bugReportTimeMs(timestamp: string): number {
  return Date.parse(fullDateTime(timestamp));
}

/** Minute precision and compact offsets (`+0530`) are accepted; the calendar and time rules still apply. */
const timestamp = z.string().refine((value) => {
  const normalized = fullDateTime(value);
  return TIME_ZONE.test(normalized) && isoDateTime.safeParse(normalized).success;
}, "Invalid datetime");

export const bugReportSchema = z
  .looseObject({
    id: requiredText,
    type: z.literal("bug_report"),
    timestamp,
    app: z.looseObject({ name: requiredText, version: z.string().optional() }),
    sessionId: requiredText,
    report: z
      .looseObject({
        title: requiredText,
        description: z.string().optional(),
        steps: z.array(z.string()).optional(),
        severity: z.enum(["low", "medium", "high", "critical"]),
        tags: z.array(z.string()).optional(),
      }),
    context: z.record(z.string(), z.unknown()),
    attachments: z.array(z.record(z.string(), z.unknown())).optional(),
    user: z.record(z.string(), z.unknown()).optional(),
    integration: z.record(z.string(), z.unknown()).optional(),
    replayId: z.string().optional(),
  });

/** A validated report envelope, including the fields the schema does not name. */
export type BugReport = z.infer<typeof bugReportSchema>;

/** JSON text with sorted object keys, so equal content always gives equal text. */
export function canonicalJson(value: unknown): string {
  return serializeReportJson(value, true);
}

/** Serializes validated JSON without depending on the JavaScript call stack or changing the stored key order. */
export function serializeReportJson(value: unknown, sortKeys = false): string {
  const chunks: string[] = [];
  const pending: Array<string | { value: unknown }> = [{ value }];
  while (pending.length > 0) {
    const next = pending.pop()!;
    if (typeof next === "string") {
      chunks.push(next);
    } else if (Array.isArray(next.value)) {
      chunks.push("[");
      pending.push("]");
      for (let index = next.value.length - 1; index >= 0; index -= 1) {
        pending.push({ value: next.value[index] });
        if (index > 0) pending.push(",");
      }
    } else if (next.value !== null && typeof next.value === "object") {
      const object = next.value as Record<string, unknown>;
      const keys = Object.keys(object);
      if (sortKeys) keys.sort();
      chunks.push("{");
      pending.push("}");
      for (let index = keys.length - 1; index >= 0; index -= 1) {
        const key = keys[index];
        pending.push({ value: object[key] }, `${JSON.stringify(key)}:`);
        if (index > 0) pending.push(",");
      }
    } else {
      chunks.push(JSON.stringify(next.value));
    }
  }
  return chunks.join("");
}
