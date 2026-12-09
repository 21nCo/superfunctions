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

// Content tabs replaced some sections that used to be headings (for example "## Python"), so
// saved links such as #python point at a tab label. tab-anchors.ts renders an anchor with that id
// before the tab group, so the browser and SvelteKit do the scrolling (and keep a restored
// position on Back and Forward); this only selects the tab the fragment names. A fragment that
// names a real element other than a tab anchor (a heading) is left alone.
export function tabSlug(label: string): string {
  return label.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

export function selectTabFromHash(hash: string, root: Document = document): boolean {
  let fragment: string;
  try {
    fragment = decodeURIComponent(hash.replace(/^#/, ""));
  } catch {
    return false;
  }
  if (!fragment) return false;
  const target = root.getElementById(fragment);
  if (target && !target.hasAttribute("data-rails-tab-anchor")) return false;
  const wanted = tabSlug(fragment);
  if (!wanted) return false;
  // An anchor belongs to the tab group right after it; without one, search the whole page.
  let scope: ParentNode = root;
  if (target) {
    let next = target.nextElementSibling;
    while (next && !next.matches("[data-docsfn-tabs]") && !next.querySelector("[data-docsfn-tabs]")) next = next.nextElementSibling;
    const group = next?.matches("[data-docsfn-tabs]") ? next : next?.querySelector("[data-docsfn-tabs]");
    const tablist = group?.querySelector('[role="tablist"]');
    if (tablist) scope = tablist;
  }
  for (const tab of scope.querySelectorAll<HTMLElement>('[data-docsfn-tabs] [role="tablist"] [role="tab"], :scope > [role="tab"]')) {
    if (tabSlug(tab.textContent ?? "") !== wanted) continue;
    if (tab.getAttribute("aria-selected") !== "true") tab.click();
    return true;
  }
  return false;
}
