import type {
  ObservationEvent,
  RequestObservation,
  RequestObservationContext,
} from "./index.js";

interface AsyncLocalStorageLike<TStore> {
  run<TResult>(store: TStore, callback: () => TResult): TResult;
  getStore(): TStore | undefined;
}

/** Holds the current request of every instance that shares it, by instance. */
export type SharedRequestStorage = AsyncLocalStorageLike<ReadonlyMap<object, unknown>>;

/**
 * Creates the request context of one instance on a storage it shares with
 * others. Node before 24 keeps every `AsyncLocalStorage` that has run and walks
 * through all of them for each new promise, so instances must not make their own.
 */
export function createSharedRequestContext<TEvent extends ObservationEvent>(
  storage: SharedRequestStorage,
): RequestObservationContext<TEvent> {
  const instance = {};
  return {
    async run<T>(
      observation: RequestObservation<TEvent>,
      work: () => T | Promise<T>,
    ): Promise<T> {
      // A copy, so that work already running keeps the requests it started with.
      const requests = new Map(storage.getStore()).set(instance, observation);
      return await storage.run(requests, work);
    },
    get(): RequestObservation<TEvent> | undefined {
      return storage.getStore()?.get(instance) as RequestObservation<TEvent> | undefined;
    },
  };
}
