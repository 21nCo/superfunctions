import { CatchFn } from "./catch-fn.js";
import type { CatchFnConfig } from "./types.js";

export { CatchFn } from "./catch-fn.js";
export { CatchFnDeliveryError, UnknownDeliveryOutcomeError } from "./delivery-error.js";
export { DeviceCollector } from "../collectors/device.js";
export type { PollOptions } from "./issue-status.js";
export type * from "./types.js";

/** Creates a bug reporter. It starts capturing context at once; `stop()` ends that. */
export function catchFn(config: CatchFnConfig): CatchFn {
  return new CatchFn(config);
}
