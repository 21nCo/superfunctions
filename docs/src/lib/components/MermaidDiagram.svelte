<script lang="ts">
  import type { CompiledMermaidBlock } from "@docsfn/core";
  import { onMount, tick } from "svelte";

  let { block }: { block: CompiledMermaidBlock } = $props();
  let theme = $state<"dark" | "neutral">();
  let svg = $state<string>();
  let box: HTMLElement;
  let revision = 0;

  // A drawn diagram is not as high as its source text. The tab remembers each diagram's shape, so on
  // reload and Back its place is right before the saved scroll position is restored. On reload that is
  // before the page's own scripts run, so the server sends this script with the box.
  const SHAPE = "docs-diagram:";
  const keepPlace = `<script>(() => {
    const box = document.currentScript.previousElementSibling;
    try { box.style.cssText = sessionStorage.getItem("${SHAPE}" + box.textContent.trim()) ?? ""; } catch {}
  })()</${"script"}>`;

  /** Shows a drawing, or the source text without one; what the reader sees below the box stays where it is. */
  async function show(drawing?: string, shape = "") {
    const root = document.documentElement;
    const element = box;
    const { top, bottom } = element.getBoundingClientRect();
    // Not every browser follows the text by itself, so none does here.
    root.style.setProperty("overflow-anchor", "none");
    svg = drawing;
    box.style.cssText = shape;
    try { sessionStorage.setItem(SHAPE + block.code.trim(), shape); } catch { /* Storage is off or full. */ }
    await tick();
    const moved = element.isConnected ? element.getBoundingClientRect().bottom - bottom : 0; // 0: the page was left.
    if (top < 0 && bottom < innerHeight && moved) scrollBy({ top: moved, behavior: "instant" });
    requestAnimationFrame(() => root.style.removeProperty("overflow-anchor"));
  }

  onMount(() => {
    try { box.style.cssText = sessionStorage.getItem(SHAPE + block.code.trim()) ?? ""; } catch { /* Storage is off. */ }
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
        const { svg: drawing } = await mermaid.render(id, source);
        if (cancelled) return;
        const element = new DOMParser().parseFromString(drawing, "image/svg+xml").documentElement;
        const [, , width, height] = (element.getAttribute("viewBox") ?? "").split(/\s+/).map(Number);
        if (width > 0 && height > 0) await show(drawing, `--diagram-width: min(${width}px, max(100%, ${Math.ceil(width * 0.75)}px)); --diagram-ratio: ${width} / ${height}`);
      } catch {
        if (!cancelled) await show();
      }
    })();
    return () => { cancelled = true; };
  });
</script>

<div bind:this={box} class="box" class:diagram={svg} role={svg ? "region" : undefined} aria-label={svg ? "Architecture diagram" : undefined} tabindex={svg ? 0 : undefined}>
  <div class="place">{#if svg}{@html svg}{:else}<pre><code>{block.code}</code></pre>{/if}</div>
</div>
{@html keepPlace}

<style>
  /* Without a remembered shape both properties are unset, and the source text has its own height. */
  .place { width: var(--diagram-width, auto); aspect-ratio: var(--diagram-ratio, auto); }
  .box:global([style*="--diagram"]) { max-width: 100%; overflow-x: auto; }
  .box:global([style*="--diagram"]) .place { position: relative; }
  .box:global([style*="--diagram"]) pre { position: absolute; inset: 0; margin: 0; }
  .diagram :global(svg) { display: block; width: 100%; max-width: none !important; }
</style>
