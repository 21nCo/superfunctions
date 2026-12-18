/**
 * Keyed seals for commit events. Capture seals each event's identity and
 * payload, and the drainer seals each cleanup decision, with a secret the
 * database never sees. A row a trigger, a migration or a direct write
 * changed no longer matches its seal, so a drain refuses it instead of
 * adopting the changed values as the event.
 */
import { createHmac, timingSafeEqual } from "crypto";

/** The shortest secret accepted, in characters. */
export const MIN_COMMIT_EVENT_SECRET_LENGTH = 32;

/** The signing key (the first secret) and every key that verifies (all of them). */
export interface CommitEventSealKeys {
  readonly sign: string;
  readonly verify: readonly string[];
}

/** The stored columns an event seal covers. */
export interface SealedEventFields {
  id: string;
  namespace: string;
  namespaceKey: string;
  type: string;
  resource: string;
  recordId: string;
  payload: string;
  createdAt: string;
}

/**
 * Validates `secret` (one string, or a list whose first entry signs and
 * whose every entry verifies, for rotation). Returns null when invalid; the
 * caller raises its own error so the secret never reaches a message.
 */
export function commitEventSealKeys(secret: unknown): CommitEventSealKeys | null {
  const list = typeof secret === "string" ? [secret] : Array.isArray(secret) ? [...secret] : null;
  if (!list || list.length === 0) return null;
  for (const entry of list) {
    if (typeof entry !== "string" || entry.length < MIN_COMMIT_EVENT_SECRET_LENGTH) return null;
  }
  return Object.freeze({ sign: list[0] as string, verify: Object.freeze(list as string[]) });
}

function mac(key: string, parts: readonly string[]): string {
  return createHmac("sha256", key).update(JSON.stringify(parts), "utf8").digest("hex");
}

function matches(keys: CommitEventSealKeys, parts: readonly string[], seal: unknown): boolean {
  if (typeof seal !== "string" || !/^[0-9a-f]{64}$/.test(seal)) return false;
  const given = Buffer.from(seal, "utf8");
  return keys.verify.some((key) => timingSafeEqual(Buffer.from(mac(key, parts), "utf8"), given));
}

function eventParts(fields: SealedEventFields): string[] {
  return [
    "datafn.commit-event.v1",
    fields.id,
    fields.namespace,
    fields.namespaceKey,
    fields.type,
    fields.resource,
    fields.recordId,
    fields.payload,
    fields.createdAt,
  ];
}

function decisionParts(eventId: string, eventSeal: string, decision: string): string[] {
  return ["datafn.commit-event-decision.v1", eventId, eventSeal, decision];
}

export function sealCommitEvent(keys: CommitEventSealKeys, fields: SealedEventFields): string {
  return mac(keys.sign, eventParts(fields));
}

export function commitEventSealMatches(keys: CommitEventSealKeys, fields: SealedEventFields, seal: unknown): boolean {
  return matches(keys, eventParts(fields), seal);
}

/** Binds a cleanup decision to the event it authorizes, through the event's seal. */
export function sealCommitEventDecision(keys: CommitEventSealKeys, eventId: string, eventSeal: string, decision: string): string {
  return mac(keys.sign, decisionParts(eventId, eventSeal, decision));
}

export function commitEventDecisionSealMatches(
  keys: CommitEventSealKeys,
  eventId: string,
  eventSeal: string,
  decision: string,
  seal: unknown,
): boolean {
  return matches(keys, decisionParts(eventId, eventSeal, decision), seal);
}
