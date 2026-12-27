import { TIMEZONE_CHANGE_RESOURCE_NAME } from "@datafn/core";
import type { EventBus } from "../events/bus.js";
import type { PullResult } from "./apply.js";

/**
 * Tells the client which timezone changes a pull result deleted. The client
 * may count one that storage never had, so storage alone does not show it.
 */
export function emitTimezoneDeletes(
  eventBus: EventBus | undefined,
  result: PullResult,
  phase: "pull" | "reconcile",
  getTimestamp: () => number,
): void {
  if (!result.ok) return;
  const ids = "changes" in result && Array.isArray(result.changes)
    ? result.changes
        .filter(({ resource, op }) => resource === TIMEZONE_CHANGE_RESOURCE_NAME && op === "delete")
        .map(({ id }) => id)
    : ("deleted" in result && result.deleted?.[TIMEZONE_CHANGE_RESOURCE_NAME]) || [];
  if (ids.length === 0) return;
  eventBus?.emit({
    type: "sync_applied",
    resource: TIMEZONE_CHANGE_RESOURCE_NAME,
    ids,
    action: "delete",
    timestampMs: getTimestamp(),
    context: { phase, resources: [TIMEZONE_CHANGE_RESOURCE_NAME] },
  });
}
