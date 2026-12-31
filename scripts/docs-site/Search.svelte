<script lang="ts">
  import { createDocsSearchRuntime, type DocsSearchRuntimeResultItem } from "@docsfn/core/search-runtime";
  import type { DocsSearchEngineAdapter } from "@docsfn/core/search-adapter";
  import { tick, untrack } from "svelte";

  // A site's search adapter can add where on the page a result matches (docs/src/lib/docs-search.ts).
  type SearchResult = DocsSearchRuntimeResultItem & { section?: { slug: string; title: string }; line?: string };

  const { searchAdapters, emptyMessage = "0 results" }: {
    searchAdapters?: DocsSearchEngineAdapter[];
    emptyMessage?: string;
  } = $props();

  let dialog: HTMLDialogElement;
  let input: HTMLInputElement;
  let trigger: HTMLButtonElement;
  let returnFocus: HTMLElement | null = null;
  // For each pointer that is down, whether its press started on the backdrop; and for the
  // pointer released last, whether it did. A click follows the release of the pointer that
  // caused it, so the click reads that, with no need for a pointerId on the click itself.
  const pressStartedOutside = new Map<number, boolean>();
  let releaseStartedOutside = false;
  let query = $state("");
  let results = $state<SearchResult[]>([]);
  // The result the arrow keys marked; focus stays in the search field.
  let marked = $state(-1);
  let openFirstWhenFound = false;
  let list: HTMLUListElement;
  let pending = $state(false);
  let failure = $state("");
  let requestId = 0;
  const runtime = createDocsSearchRuntime({
    searchAdapters: untrack(() => searchAdapters),
    loadArtifact: async () => {
      const response = await fetch("/docs/search.json");
      if (!response.ok) throw new Error("Could not load documentation search.");
      return response.json();
    },
  });

  function openSearch() {
    if (!dialog.open) {
      const active = document.activeElement;
      returnFocus = active instanceof HTMLElement && active !== document.body ? active : null;
      openFirstWhenFound = false;
      dialog.showModal();
    }
    input.focus();
  }

  // Outside the dialog's box (its border included) is the backdrop. A click only closes the
  // search when both the press and the release were there, so a drag that starts or ends in the
  // panel (selecting text, dragging the scrollbar) keeps it open.
  function outside(event: MouseEvent) {
    const box = dialog.getBoundingClientRect();
    return event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom;
  }

  function pressOnBackdrop(event: PointerEvent) {
    pressStartedOutside.set(event.pointerId, event.target === dialog && outside(event));
  }

  function release(event: PointerEvent) {
    releaseStartedOutside = pressStartedOutside.get(event.pointerId) ?? false;
    pressStartedOutside.delete(event.pointerId);
  }

  function forgetPress(event: PointerEvent) {
    pressStartedOutside.delete(event.pointerId);
  }

  function closeOnBackdrop(event: MouseEvent) {
    const started = releaseStartedOutside;
    releaseStartedOutside = false;
    if (started && event.target === dialog && outside(event)) dialog.close();
  }

  // Focus goes back to what had it when the search opened, or to the search button when
  // nothing did (Safari doesn't focus a clicked button). A result link navigates away anyway.
  function restoreFocus() {
    const target = returnFocus?.isConnected ? returnFocus : trigger;
    returnFocus = null;
    // A result can lead to a section of this page, which the focus must not scroll away from.
    target?.focus({ preventScroll: true });
  }

  function shortcut(event: KeyboardEvent) {
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
      event.preventDefault();
      openSearch();
    }
  }

  const resultHref = ({ path, section }: SearchResult) => section ? `${path}#${section.slug}` : path;

  // The link itself navigates, as on a click, so the site's router handles it.
  function openResult(index: number) {
    list.querySelectorAll("a")[index]?.click();
  }

  async function mark(index: number) {
    marked = index;
    await tick();
    list.querySelectorAll("a")[index]?.scrollIntoView({ block: "nearest" });
  }

  function searchKey(event: KeyboardEvent) {
    // Enter and the arrows also confirm and move through an input method's suggestions.
    // Safari ends the input before that key arrives, and marks it only with key code 229.
    if (event.isComposing || event.keyCode === 229 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (event.key === "Escape") {
      // Browsers spend the first Escape on emptying a search field.
      dialog.close();
    } else if (event.key === "Enter") {
      if (pending) openFirstWhenFound = true;
      else openResult(Math.max(marked, 0));
    } else if (event.key === "ArrowDown" && results.length) {
      void mark(Math.min(marked + 1, results.length - 1));
    } else if (event.key === "ArrowUp" && marked >= 0) {
      void mark(Math.max(marked - 1, 0));
    } else {
      return;
    }
    event.preventDefault();
  }

  async function search() {
    const current = ++requestId;
    failure = "";
    results = [];
    marked = -1;
    openFirstWhenFound = false;
    pending = Boolean(query.trim());
    if (!pending) return;
    try {
      const found = await runtime.query({ query, scope: "all", limit: 10 });
      if (current === requestId) results = found;
    } catch {
      if (current === requestId) failure = "Search is unavailable. Please try again.";
    } finally {
      if (current === requestId) pending = false;
    }
    if (current !== requestId || !openFirstWhenFound || !dialog.open) return;
    await tick();
    openResult(0);
  }
</script>

<svelte:window onkeydown={shortcut} />
<button bind:this={trigger} class="docsfn-search-trigger" type="button" onclick={openSearch} aria-haspopup="dialog">
  Search <span aria-hidden="true">⌘/Ctrl K</span>
</button>
<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_noninteractive_element_interactions -->
<dialog bind:this={dialog} aria-labelledby="docs-search-title" onpointerdown={pressOnBackdrop} onpointerup={release} onpointercancel={forgetPress} onclick={closeOnBackdrop} onclose={restoreFocus}>
  <div class="search-panel">
    <div class="search-heading">
      <h2 id="docs-search-title">Search documentation</h2>
      <button type="button" onclick={() => dialog.close()} aria-label="Close search">Close</button>
    </div>
    <label for="docs-search-query">Search terms</label>
    <input id="docs-search-query" bind:this={input} role="combobox" aria-autocomplete="list" aria-expanded={results.length > 0} aria-controls="docs-search-results"
      aria-activedescendant={marked >= 0 ? `docs-search-result-${marked}` : undefined} onkeydown={searchKey} value={query} oninput={(event) => { query = event.currentTarget.value; void search(); }} type="search" autocomplete="off" placeholder="Search documentation…" />
    <p role="status">{failure ? "" : pending ? "Searching…" : !query.trim() ? "Enter a term to search." : results.length ? `${results.length} results` : emptyMessage}</p>
    {#if failure}<p role="alert">{failure}</p>{/if}
    <ul bind:this={list} id="docs-search-results" role="listbox" aria-label="Search results">
      {#each results as result, index (`${result.id}:${result.path}`)}
        <li role="presentation">
          <a id={`docs-search-result-${index}`} role="option" aria-selected={index === marked} href={resultHref(result)} onclick={() => dialog.close()}>
            <span class="search-title">{result.title}</span>
            {#if result.section}<span class="search-place search-section">{result.section.title}</span>{/if}
            {#if result.line}<span class="search-place">{result.line}</span>{/if}
          </a>
        </li>
      {/each}
    </ul>
  </div>
</dialog>

<style>
  button { cursor: pointer; border: 1px solid var(--docsfn-color-border); border-radius: .375rem; padding: .45rem .65rem; color: var(--docsfn-color-fg); background: var(--docsfn-color-surface); }
  .docsfn-search-trigger { display: flex; gap: .75rem; align-items: center; }
  .docsfn-search-trigger span { font-size: .7rem; color: var(--docsfn-color-muted); }
  /* Tailwind's base reset sets margin: 0 on every element, which removes the browser's
     margin: auto that centres a modal <dialog>; set it back. Padding and scrolling sit on the inner
     panel, so the panel never reports the dialog element as the click target. */
  dialog { box-sizing: border-box; width: min(38rem, calc(100vw - 2rem)); margin: auto; padding: 0; overflow: hidden; border: 1px solid var(--docsfn-color-border); border-radius: .75rem; background: var(--docsfn-color-surface); color: var(--docsfn-color-fg); }
  .search-panel { box-sizing: border-box; max-height: min(80vh, calc(100dvh - 2rem)); overflow: auto; padding: 1.25rem; }
  dialog::backdrop { background: rgb(15 23 42 / .45); }
  /* The dark theme's page is near black, so the light-mode tint barely shows; darken more. */
  :global(:root[data-theme="dark"]) dialog::backdrop { background: rgb(0 0 0 / .7); }
  @media (prefers-color-scheme: dark) {
    :global(:root:not([data-theme="light"])) dialog::backdrop { background: rgb(0 0 0 / .7); }
  }
  .search-heading { display: flex; align-items: center; justify-content: space-between; gap: 1rem; margin-bottom: 1rem; }
  h2 { font-size: 1.1rem; margin: 0; }
  label { display: block; margin-bottom: .35rem; }
  input { box-sizing: border-box; width: 100%; padding: .65rem; border: 1px solid var(--docsfn-color-border); border-radius: .375rem; color: inherit; background: var(--docsfn-color-bg); }
  p { font-size: .875rem; }
  ul { list-style: none; padding: 0; }
  a { display: block; padding: .65rem; color: var(--docsfn-color-primary); border-radius: .25rem; }
  a:hover, a:focus-visible, a[aria-selected="true"] { background: var(--docsfn-color-accent-soft); }
  a[aria-selected="true"] { outline: 2px solid currentColor; outline-offset: -2px; }
  .search-title, .search-place { display: block; }
  .search-place { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: .875rem; color: var(--docsfn-color-muted); }
  .search-section { color: var(--docsfn-color-fg); }
  @media (max-width: 600px) { .docsfn-search-trigger span { display: none; } }
</style>
