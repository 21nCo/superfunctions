<script lang="ts">
  // A labelled, focusable scroll region around one table (see scroll-tables.ts). It is Svelte
  // markup, so the server renders it and DocsFn's HTML sanitizer never sees its attributes.
  let { label = "Table", children }: { label?: string; children?: import("svelte").Snippet } = $props();
</script>

<!-- A scrolling region must take keyboard focus so the arrow keys can scroll it (WCAG 2.1.1). -->
<!-- svelte-ignore a11y_no_noninteractive_tabindex -->
<div class="rails-table-scroll" role="region" tabindex="0" aria-label={label}>{@render children?.()}</div>
