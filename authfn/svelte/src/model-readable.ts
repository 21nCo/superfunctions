import { readable, type Readable } from 'svelte/store';

/** A screen model's snapshots as a Svelte readable store. Not exported from the package. */
export function toReadable<TState>(model: {
  getState(): TState;
  subscribe(listener: (state: TState) => void): () => void;
}): Readable<TState> {
  const { subscribe } = readable(model.getState(), (set) => {
    set(model.getState());
    return model.subscribe(set);
  });
  return { subscribe };
}
