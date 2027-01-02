export interface ModelState<TState extends object> {
  getState(): TState;
  /** Subscribes to future snapshots; returns the unsubscribe function. */
  subscribe(listener: (state: TState) => void): () => void;
  /** Replaces the snapshot and delivers it, after any snapshot still being delivered. */
  publish(update: Partial<TState>): void;
}

/** Frozen snapshots and their listeners for a screen model. Not exported from the package. */
export function createModelState<TState extends object>(initial: TState): ModelState<TState> {
  const listeners = new Set<(state: TState) => void>();
  const notifications: TState[] = [];
  let state: TState = Object.freeze({ ...initial });

  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    publish(update) {
      state = Object.freeze({ ...state, ...update });
      notifications.push(state);
      if (notifications.length > 1) return;
      for (const snapshot of notifications) {
        for (const listener of [...listeners]) {
          if (!listeners.has(listener)) continue;
          try {
            listener(snapshot);
          } catch {
            // Observers cannot interrupt a request or prevent other observers from updating.
          }
        }
      }
      notifications.length = 0;
    }
  };
}
