// Keeps the heading a #fragment names just below the sticky header until the reader moves.
// The browser scrolls to it once, before the header's height is known (it wraps on phones), and
// SvelteKit restores a saved position on reload and Back; a diagram or picture above the heading
// that loads later moves it again. The offset itself is the heading's scroll-margin-top (HashPlace.svelte).
const READER_INPUT = ["wheel", "touchmove", "pointerdown", "keydown"] as const;

function hashTarget(hash: string): HTMLElement | null {
  try {
    return document.getElementById(decodeURIComponent(hash.slice(1)));
  } catch {
    return null;
  }
}

/** Puts the element the fragment names in place and holds it there; returns a stop function. */
export function holdHashTarget(hash: string): () => void {
  const target = hashTarget(hash);
  if (!target) return () => {};

  let top = 0;
  let height = 0;
  const place = () => {
    if (!target.isConnected) return stop();
    target.scrollIntoView({ block: "start", behavior: "instant" });
    top = target.getBoundingClientRect().top;
    height = document.documentElement.scrollHeight;
  };
  // Find in page and screen readers scroll without input events: the heading moved, the page did not grow.
  const onScroll = () => {
    if (document.documentElement.scrollHeight === height && Math.abs(target.getBoundingClientRect().top - top) > 2) stop();
  };
  // Observing also reports the current sizes, so this places the heading once more after layout.
  const observer = new ResizeObserver(place);
  const stop = () => {
    clearTimeout(timer);
    observer.disconnect();
    removeEventListener("scroll", onScroll);
    for (const type of READER_INPUT) removeEventListener(type, stop, true);
  };

  place();
  // SvelteKit's focus reset scrolls back to the restored position in a timer it has already set.
  const timer = setTimeout(place);
  observer.observe(document.body);
  const header = document.querySelector(".rails-header, .docsfn-topbar");
  if (header) observer.observe(header);
  addEventListener("scroll", onScroll, { passive: true });
  for (const type of READER_INPUT) addEventListener(type, stop, { capture: true, passive: true });
  return stop;
}
