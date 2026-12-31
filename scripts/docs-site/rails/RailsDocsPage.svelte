<script lang="ts">
  import DocsContent from "@docsfn/svelte/DocsContent.svelte";
  import type { Component, ComponentProps } from "svelte";
  import type { CompiledMermaidBlock } from "@docsfn/core";
  import DocsLayout from "@docsfn/svelte/DocsLayout.svelte";
  import ApiReferenceRenderer from "@docsfn/svelte/ApiReferenceRenderer.svelte";
  import Breadcrumbs from "@docsfn/svelte/Breadcrumbs.svelte";
  import Pagination from "@docsfn/svelte/Pagination.svelte";
  import InstallBar from "./InstallBar.svelte";
  import { canonicalUrl, type RailsSite } from "./site";
  import type { RailsPageMeta } from "./page";
  import { afterNavigate } from "$app/navigation";
  import { selectTabFromHash } from "./tab-hash";
  import { watchCodeFocus } from "./code-focus";
  import RailsTableScroll from "./RailsTableScroll.svelte";
  import { TABLE_SCROLL_COMPONENT } from "./scroll-tables";
  import { inlineCode } from "./inline-code";

  // The component blocks wrapTables (page.ts) puts around tables.
  const components = { [TABLE_SCROLL_COMPONENT]: RailsTableScroll };

  interface Props {
    site: RailsSite;
    renderMermaid?: Component<{ block: CompiledMermaidBlock }>;
    // Shapes from loadRailsDocsPage, passed straight to the docsfn components.
    data: {
      rails: RailsPageMeta;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      routeEntry: { kind: "page" } | { kind: "api"; api: any };
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      surface: any;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      sidebar: any;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      compiled?: any;
    };
  }

  const { site, data, renderMermaid }: Props = $props();
  // DocsFn's legacy renderer accepts Svelte 5 components at runtime.
  const mermaidRenderer = $derived(renderMermaid as ComponentProps<typeof DocsContent>["renderMermaid"]);
  const rails = $derived(data.rails);
  const pageTitle = $derived(rails.route === "/docs" ? `${site.name} docs` : `${rails.title}: ${site.name} docs`);
  // DocsFn's canonical URL (site.canonicalUrl is the deploy's public origin), else the live origin.
  const canonical = $derived(data.surface?.canonicalUrl?.startsWith("https://") ? data.surface.canonicalUrl : canonicalUrl(site, rails.route));
  const breadcrumbs = $derived(
    `<script type="application/ld+json">${JSON.stringify({
      "@context": "https://schema.org",
      "@type": "BreadcrumbList",
      itemListElement: [
        { "@type": "ListItem", position: 1, name: site.name, item: `${site.liveOrigin}/` },
        { "@type": "ListItem", position: 2, name: "Docs", item: `${site.liveOrigin}/docs` },
        ...(rails.route === "/docs" ? [] : [{ "@type": "ListItem", position: 3, name: rails.title, item: canonical }]),
      ],
    }).replaceAll("<", "\\u003c")}<\/script>`,
  );
  // Open the tab a saved #fragment names, on load and after each client-side page change.
  // Scrolling is left to the browser and SvelteKit (see tab-anchors.ts).
  afterNavigate(() => {
    selectTabFromHash(location.hash);
  });
  // Code blocks that scroll sideways must be reachable from the keyboard (see code-focus.ts).
  $effect(() => watchCodeFocus(document.body));
</script>

<!-- Short Markdown labels (titles, descriptions, ledes) show their code spans as code. -->
{#snippet inline(text: string)}{#each inlineCode(text) as part, p (p)}{#if part.code}<code>{part.text}</code>{:else}{part.text}{/if}{/each}{/snippet}

<svelte:window onhashchange={() => selectTabFromHash(location.hash)} />

<svelte:head>
  <title>{pageTitle}</title>
  {#if rails.description}<meta name="description" content={rails.description} />{/if}
  <link rel="canonical" href={canonical} />
  {#if rails.markdownPath}<link rel="alternate" type="text/markdown" href={rails.markdownPath} />{/if}
  <meta property="og:type" content="article" />
  <meta property="og:site_name" content={`${site.name} docs`} />
  <meta property="og:title" content={pageTitle} />
  {#if rails.description}<meta property="og:description" content={rails.description} />{/if}
  <meta property="og:url" content={canonical} />
  {@html breadcrumbs}
</svelte:head>

{#if rails.isHome}
  <main class="rails-home" id="main_content" tabindex="-1">
    <section class="sf-frame sf-row">
      <div class="sf-rail" aria-hidden="true"></div>
      <div class="sf-body rails-hero sf-dots">
        <div class="rails-hero-inner">
          <h1>{rails.title}</h1>
          {#if rails.description}<p class="rails-lede">{@render inline(rails.description)}</p>{/if}
          {#if site.install}<div class="rails-hero-install"><InstallBar command={site.install} /></div>{/if}
        </div>
      </div>
      <div class="sf-rail" aria-hidden="true"></div>
    </section>
    <section class="sf-frame sf-row" aria-label="Sections">
      <div class="sf-rail"><span class="sf-num">01</span></div>
      <div class="sf-body">
        <div class="rails-grid">
          {#each rails.cards as card (card.href)}
            <a class="rails-card" href={card.href}>
              <span class="rails-card-t">{@render inline(card.title)}</span>
              {#if card.description}<span class="rails-card-d">{@render inline(card.description)}</span>{/if}
              {#if card.count > 1}<span class="rails-card-c">{card.count} pages</span>{/if}
            </a>
          {/each}
        </div>
      </div>
      <div class="sf-rail" aria-hidden="true"></div>
    </section>
    {#if data.compiled}
      <!-- The site's own docs home page (content/docs/index.md), under the section cards. -->
      <section class="sf-frame sf-row" aria-label="Overview">
        <div class="sf-rail"><span class="sf-num">02</span></div>
        <div class="sf-body rails-home-body">
          {#key rails.route}<DocsContent compiled={data.compiled} {components} renderMermaid={mermaidRenderer} />{/key}
        </div>
        <div class="sf-rail" aria-hidden="true"></div>
      </section>
    {/if}
  </main>
{:else}
  <!-- Remount the whole layout per page: DocsFn's contents list watches headings it found
       on mount, and the phone drawer's open state lives in the layout. -->
  {#key rails.route}
  <div class="sf-frame sf-row">
    <div class="sf-rail" aria-hidden="true"></div>
    <div class="sf-body rails-layout">
      <DocsLayout surface={data.surface} sidebar={data.sidebar}>
        <div class="rails-page-top">
          <Breadcrumbs surface={data.surface} />
          {#if rails.markdownPath}<a class="rails-md" href={rails.markdownPath} data-sveltekit-reload>View as Markdown</a>{/if}
        </div>
        {#if data.routeEntry.kind === "page" && data.compiled}
          <article id="main_content" tabindex="-1">
            {#if rails.showTitle}
              <header class="rails-page-head">
                <h1>{rails.title}</h1>
                {#if rails.showLede && rails.description}<p class="rails-page-lede">{@render inline(rails.description)}</p>{/if}
              </header>
            {/if}
            <DocsContent compiled={data.compiled} {components} renderMermaid={mermaidRenderer} />
          </article>
        {:else if data.routeEntry.kind === "api"}
          <article id="main_content" tabindex="-1"><ApiReferenceRenderer api={data.routeEntry.api} /></article>
        {/if}
        <Pagination surface={data.surface} />
      </DocsLayout>
    </div>
    <div class="sf-rail" aria-hidden="true"></div>
  </div>
  {/key}
{/if}

<style>
  .rails-home-body {
    padding: 48px 24px 64px;
  }
  .rails-home-body > :global(*) {
    max-width: 46rem;
  }
  /* The hero already shows the page title. */
  .rails-home-body :global(.docsfn-content > h1:first-child) {
    display: none;
  }
  .rails-hero {
    padding: 96px 24px 80px;
    position: relative;
  }
  .rails-hero-inner {
    position: relative;
    max-width: 760px;
    margin: 0 auto;
    text-align: center;
    background: radial-gradient(ellipse 60% 60% at 50% 50%, var(--bg) 45%, transparent 85%);
    padding: 24px;
  }
  h1 {
    margin: 0;
    color: var(--strong);
    font-size: clamp(36px, 4.4vw, 60px);
    font-weight: 300;
    letter-spacing: -0.03em;
    line-height: 1.05;
    text-wrap: balance;
  }
  .rails-lede {
    margin: 18px auto 0;
    max-width: 600px;
    color: var(--muted);
    font-size: 17px;
    line-height: 1.6;
  }
  .rails-hero-install {
    margin: 28px auto 0;
    max-width: 520px;
  }
  .rails-grid {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
  }
  .rails-card {
    display: grid;
    align-content: start;
    gap: 10px;
    padding: 28px;
    min-height: 180px;
    border-right: 1px solid var(--border);
    border-bottom: 1px solid var(--border);
    color: inherit;
    text-decoration: none;
  }
  .rails-card:nth-child(3n) {
    border-right: 0;
  }
  .rails-card:hover {
    background: var(--accent-soft);
  }
  .rails-card-t {
    font-size: 18px;
    font-weight: 500;
    color: var(--strong);
  }
  .rails-card-t code {
    font-family: var(--rails-mono);
    font-size: 0.9em;
  }
  .rails-card-d {
    font-size: 14px;
    color: var(--muted);
    line-height: 1.55;
  }
  .rails-card-c {
    font-size: 12px;
    color: var(--faint);
    margin-top: auto;
  }
  .rails-layout {
    border-bottom: 0;
  }
  .rails-page-top {
    display: flex;
    justify-content: space-between;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px 16px;
    margin-bottom: 8px;
    font-size: 13px;
  }
  .rails-page-head {
    margin: 8px 0 28px;
  }
  .rails-page-head h1 {
    font-size: clamp(32px, 3.4vw, 44px);
    letter-spacing: -0.025em;
    line-height: 1.1;
  }
  .rails-page-lede {
    margin: 14px 0 0;
    color: var(--muted);
    font-size: 17px;
    line-height: 1.6;
  }
  .rails-md {
    color: var(--muted);
    border: 1px solid var(--border);
    padding: 4px 10px;
    white-space: nowrap;
    text-decoration: none;
  }
  .rails-md:hover {
    color: var(--strong);
    background: var(--soft);
  }
  @media (max-width: 1023px) {
    .rails-grid {
      grid-template-columns: minmax(0, 1fr);
    }
    .rails-card {
      border-right: 0;
      min-height: 0;
    }
    .rails-hero {
      padding: 48px 16px;
    }
  }
</style>
