<!-- Puts the section a #fragment names below the sticky header on load, on every page change and
     on Back. Each docs page renders one. -->
<script lang="ts">
  import { onDestroy } from "svelte";
  import { afterNavigate } from "$app/navigation";
  import { earlyReaderScript, holdHashTarget, keepEarlyReader } from "./hash-place";

  /** Runs first, for content the fragment must reveal before it can be scrolled to. */
  const { reveal }: { reveal?: (hash: string) => void } = $props();

  let release = () => {};
  function arrive() {
    release();
    reveal?.(location.hash);
    release = holdHashTarget(location.hash);
  }
  afterNavigate(({ type }) => {
    if (type === "enter") keepEarlyReader();
    arrive();
  });
  onDestroy(() => release());
</script>

<svelte:head>{@html earlyReaderScript}</svelte:head>
<!-- Back from another site can show the kept page again without loading it. -->
<svelte:window onhashchange={arrive} onpageshow={(event) => { if (event.persisted) arrive(); }} />

<style>
  /* DocsFn's theme leaves 1rem, which the sticky header covers. */
  :global(:is(h1, h2, h3, h4, h5, h6)[id]) {
    scroll-margin-top: calc(var(--docsfn-sticky-top-offset, 57px) + 1rem);
  }
</style>
