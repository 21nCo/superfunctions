// Keyboard support for DocsFn content tabs, until DocsFn adds it (DOC-25). DocsFn renders a
// tablist whose inactive tabs have tabindex="-1" and only respond to clicks, so keyboard users
// can reach the active tab but never the others. This adds the WAI-ARIA tabs pattern: Left and
// Right move to the previous or next tab (wrapping), Home and End to the first or last, and the
// tab that receives focus is activated.

const KEYS = new Set(["ArrowLeft", "ArrowRight", "Home", "End"]);

export function tabKeydown(event: KeyboardEvent): void {
  if (!KEYS.has(event.key) || event.altKey || event.ctrlKey || event.metaKey) return;
  const target = event.target;
  if (!(target instanceof Element)) return;
  const tab = target.closest('[data-docsfn-tabs] [role="tablist"] [role="tab"]');
  const tablist = tab?.closest('[role="tablist"]');
  if (!tab || !tablist) return;
  const tabs = Array.from(tablist.querySelectorAll<HTMLElement>('[role="tab"]'));
  const index = tabs.indexOf(tab as HTMLElement);
  if (index < 0 || tabs.length < 2) return;
  const next = event.key === "Home" ? 0
    : event.key === "End" ? tabs.length - 1
    : (index + (event.key === "ArrowRight" ? 1 : -1) + tabs.length) % tabs.length;
  event.preventDefault();
  tabs[next].click();
  tabs[next].focus();
}
