// Content tabs replaced some sections that used to be headings (for example "## Python"), so
// saved links such as #python point at a tab label. tab-anchors.ts renders an anchor with that id
// before the tab group, so the browser and SvelteKit do the scrolling (and keep a restored
// position on Back and Forward); this only selects the tab the fragment names. A fragment that
// names a real element other than a tab anchor (a heading) is left alone. Keyboard support for
// the tabs themselves comes from @docsfn/svelte.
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
