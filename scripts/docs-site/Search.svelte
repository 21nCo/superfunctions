<script lang="ts">
  import { createDocsSearchRuntime, type DocsSearchRuntimeResultItem } from "@docsfn/core/search-runtime";
  import type { DocsSearchEngineAdapter } from "@docsfn/core/search-adapter";
  import { untrack } from "svelte";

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
  let results = $state<DocsSearchRuntimeResultItem[]>([]);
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
    target?.focus();
  }

  function shortcut(event: KeyboardEvent) {
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
      event.preventDefault();
      openSearch();
    }
  }

  async function search() {
    const current = ++requestId;
    failure = "";
    results = [];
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
    <input id="docs-search-query" bind:this={input} value={query} oninput={(event) => { query = event.currentTarget.value; void search(); }} type="search" autocomplete="off" placeholder="Search documentation…" />
    <p role="status">{failure ? "" : pending ? "Searching…" : !query.trim() ? "Enter a term to search." : results.length ? `${results.length} results` : emptyMessage}</p>
    {#if failure}<p role="alert">{failure}</p>{/if}
    <ul>
      {#each results as result (`${result.id}:${result.path}`)}
        <li><a href={result.path} onclick={() => dialog.close()}>{result.title}</a></li>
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
  a:hover, a:focus-visible { background: var(--docsfn-color-accent-soft); }
  @media (max-width: 600px) { .docsfn-search-trigger span { display: none; } }
</style>
