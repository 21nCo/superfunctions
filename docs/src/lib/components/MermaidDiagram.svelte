<script lang="ts">
  import type { CompiledMermaidBlock } from "@docsfn/core";
  import { onMount } from "svelte";

  let { block }: { block: CompiledMermaidBlock } = $props();
  let theme = $state<"dark" | "neutral">();
  let diagram = $state<{ svg: string; width: number }>();
  let revision = 0;

  onMount(() => {
    const root = document.documentElement;
    const updateTheme = () => { theme = root.dataset.theme === "dark" ? "dark" : "neutral"; };
    const observer = new MutationObserver(updateTheme);
    observer.observe(root, { attributes: true, attributeFilter: ["data-theme"] });
    updateTheme();
    return () => observer.disconnect();
  });

  $effect(() => {
    if (!theme) return;
    const config = { theme, startOnLoad: false, securityLevel: "strict" as const, suppressErrorRendering: true };
    const id = `${block.id.replace(/[^a-z0-9_-]/gi, "-")}-${++revision}`;
    const source = block.code;
    let cancelled = false;

    void (async () => {
      try {
        const { default: mermaid } = await import("mermaid");
        if (cancelled) return;
        mermaid.initialize(config);
        const { svg } = await mermaid.render(id, source);
        if (cancelled) return;
        const element = new DOMParser().parseFromString(svg, "image/svg+xml").documentElement;
        const width = Number(element.getAttribute("viewBox")?.split(/\s+/)[2]);
        if (width > 0) diagram = { svg, width };
      } catch {
        if (!cancelled) diagram = undefined;
      }
    })();
    return () => { cancelled = true; };
  });
</script>

{#if diagram}
  <div class="diagram" role="region" aria-label="Architecture diagram" tabindex="0">
    <div style:width={`min(${diagram.width}px, max(100%, ${Math.ceil(diagram.width * 0.75)}px))`}>
      {@html diagram.svg}
    </div>
  </div>
{:else}
  <pre><code>{block.code}</code></pre>
{/if}

<style>
  .diagram { max-width: 100%; overflow-x: auto; }
  .diagram :global(svg) { display: block; width: 100%; max-width: none !important; }
</style>
