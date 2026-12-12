import type { ShellLayoutOptions } from '@uifn/shell';

type MatchMedia = NonNullable<ShellLayoutOptions['matchMedia']>;
type MediaList = ReturnType<MatchMedia>;

export interface DeferredMatchMedia {
  readonly matchMedia: MatchMedia | undefined;
  /** Starts forwarding change listeners and replays a change missed before. */
  connect(): void;
}

/**
 * Wraps `matchMedia` so a layout the shell creates during rendering registers its viewport listener only once the
 * shell's effect, which owns the cleanup, runs. A shell unmounted before that never leaves a listener behind.
 */
export function deferMatchMedia(source: MatchMedia | undefined): DeferredMatchMedia {
  const lists: Array<{ media: MediaList; listeners: Set<() => void>; matched: boolean }> = [];
  let connected = false;
  return {
    matchMedia: source && ((query) => {
      const media = source(query);
      const entry = { media, listeners: new Set<() => void>(), matched: media.matches };
      lists.push(entry);
      return {
        get matches() { return media.matches; },
        addEventListener(_type: 'change', listener: () => void) {
          entry.listeners.add(listener);
          if (connected) add(media, listener);
        },
        removeEventListener(_type: 'change', listener: () => void) {
          if (entry.listeners.delete(listener) && connected) remove(media, listener);
        },
      };
    }),
    connect() {
      if (connected) return;
      connected = true;
      for (const entry of lists) {
        for (const listener of entry.listeners) add(entry.media, listener);
        if (entry.media.matches !== entry.matched) for (const listener of entry.listeners) listener();
      }
    },
  };
}

function add(media: MediaList, listener: () => void): void {
  if (media.addEventListener) media.addEventListener('change', listener);
  else media.addListener?.(listener);
}

function remove(media: MediaList, listener: () => void): void {
  if (media.removeEventListener) media.removeEventListener('change', listener);
  else media.removeListener?.(listener);
}
