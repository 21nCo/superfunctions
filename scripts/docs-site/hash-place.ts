// Keeps the heading a #fragment names just below the sticky header until the reader moves.
// The browser scrolls to it once, before the header's height is known (it wraps on phones), and
// SvelteKit restores a saved position on reload and Back; a diagram or picture above the heading
// that loads later moves it again. The offset itself is the heading's scroll-margin-top (HashPlace.svelte).
// A reader who has scrolled on keeps their own place: the history entry remembers it, and the
// position the browser and SvelteKit restore on reload and Back then stands.
const READER_INPUT = ["wheel", "touchmove", "pointerdown", "keydown"] as const;
const READER_PLACE = "docs-site:reader-place";

const EARLY_READER = "docsSiteReaderScrolled";

/** Runs in the page's head: notes a reader who scrolls the heading away before the page's own scripts have started. */
export const earlyReaderScript = `<script>(() => {
  let top;
  const headingTop = () => {
    try { return document.getElementById(decodeURIComponent(location.hash.slice(1)))?.getBoundingClientRect().top; } catch {}
  };
  const input = () => { top ??= headingTop(); };
  for (const type of ${JSON.stringify(READER_INPUT)}) addEventListener(type, input, { capture: true, passive: true });
  addEventListener("scroll", () => {
    if (top !== undefined && Math.abs(headingTop() - top) > 2) window.${EARLY_READER} = true;
  }, { passive: true });
})()</${"script"}>`;

const keepReaderPlace = () => history.replaceState({ ...history.state, [READER_PLACE]: true }, "");

/** On the first load, leaves a reader who has already scrolled where they are. */
export function keepEarlyReader(): void {
  if (location.hash && (window as unknown as Record<string, unknown>)[EARLY_READER]) keepReaderPlace();
}

function hashTarget(hash: string): HTMLElement | null {
  try {
    return document.getElementById(decodeURIComponent(hash.slice(1)));
  } catch {
    return null;
  }
}

/** Puts the element the fragment names in place and holds it until the reader moves; returns a stop function. */
export function holdHashTarget(hash: string): () => void {
  const target = hashTarget(hash);
  if (!target || history.state?.[READER_PLACE]) return () => {};

  let top = 0;
  let height = 0;
  let placed = false;
  let held = true;
  const place = () => {
    if (!target.isConnected) return stop();
    target.scrollIntoView({ block: "start", behavior: "instant" });
    top = target.getBoundingClientRect().top;
    height = document.documentElement.scrollHeight;
  };
  // Observing also reports the current sizes, so this places the heading once more after layout.
  const observer = new ResizeObserver(place);
  const letGo = () => {
    held = false;
    clearTimeout(timer);
    observer.disconnect();
    for (const type of READER_INPUT) removeEventListener(type, letGo, true);
  };
  const stop = () => {
    letGo();
    removeEventListener("scroll", onScroll);
  };
  // A tap or a key alone is no move, so this listens on after the heading is let go. Find in page and
  // screen readers scroll without input events: the heading moved, the page did not grow.
  const onScroll = () => {
    // Another page or section has its own history entry.
    if (!target.isConnected || location.hash !== hash) return stop();
    if (held && (!placed || document.documentElement.scrollHeight !== height)) return;
    if (Math.abs(target.getBoundingClientRect().top - top) <= 2) return;
    stop();
    // SvelteKit carries other keys of an entry's state along; its own replaceState loses page.state on reload.
    keepReaderPlace();
  };

  place();
  // SvelteKit's focus reset scrolls back to the restored position in a timer it has already set.
  const timer = setTimeout(() => {
    place();
    placed = true;
  });
  observer.observe(document.body);
  const header = document.querySelector(".rails-header, .docsfn-topbar");
  if (header) observer.observe(header);
  addEventListener("scroll", onScroll, { passive: true });
  for (const type of READER_INPUT) addEventListener(type, letGo, { capture: true, passive: true });
  return stop;
}
