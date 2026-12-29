import { AsyncLocalStorage } from "node:async_hooks";
import type { ObservationEvent, RequestObservationContext } from "./index.js";
import { createSharedRequestContext, type SharedRequestStorage } from "./shared-context.js";

const storage: SharedRequestStorage = new AsyncLocalStorage();

export function createAsyncLocalRequestContext<
  TEvent extends ObservationEvent = ObservationEvent,
>(): RequestObservationContext<TEvent> {
  return createSharedRequestContext<TEvent>(storage);
}
