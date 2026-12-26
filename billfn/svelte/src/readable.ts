import { readable, type Readable } from 'svelte/store';

/** A Svelte store over a `@billfn/client` model. */
export function toReadable<T>(model: {
  getState(): T;
  subscribe(listener: (state: T) => void): () => void;
}): Readable<T> {
  const { subscribe } = readable(model.getState(), (set) => {
    set(model.getState());
    return model.subscribe(set);
  });
  return { subscribe };
}
