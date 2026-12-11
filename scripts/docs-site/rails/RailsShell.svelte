<script lang="ts">
  import { onMount, type Component, type Snippet } from "svelte";
  import ThemeSwitcher from "./ThemeSwitcher.svelte";
  import { docsSiteIndexable, type RailsSite } from "./site";

  interface Props {
    site: RailsSite;
    pathname: string;
    /** Whether the site has an API reference under /docs/api. */
    hasApi?: boolean;
    search?: Component;
    /** The site's DocsFn `navigation.topNav`; its on-site links become the header links. */
    topNav?: readonly { label: string; href: string; external?: boolean }[];
    /** DocsFn `site.showFooter`: false hides the footer. */
    showFooter?: boolean;
    children: Snippet;
  }

  const { site, pathname, hasApi = false, search: Search, topNav = [], showFooter = true, children }: Props = $props();
  const fallbackLinks = $derived([
    { label: "Guides", href: "/docs" },
    ...(hasApi ? [{ label: "API reference", href: "/docs/api" }] : []),
  ]);
  const configured = $derived(topNav.filter((item) => !item.external && item.href.startsWith("/")));
  const links = $derived(configured.length > 0 ? configured : fallbackLinks);
  // The current section is the longest link the path sits under.
  const current = $derived(
    links
      .filter((link) => pathname === link.href || pathname.startsWith(`${link.href}/`))
      .sort((a, b) => b.href.length - a.href.length)[0]?.href,
  );
  const indexable = docsSiteIndexable();
  const host = $derived(new URL(site.liveOrigin).host);
  const isDocsPath = (href: string) => href === "/docs" || href.startsWith("/docs/");

  // Keep docsfn's sticky sidebar and contents below the header, which wraps on phones.
  let header: HTMLElement;
  onMount(() => {
    const update = () => {
      const height = header.getBoundingClientRect().height;
      if (height > 0) document.documentElement.style.setProperty("--docsfn-sticky-top-offset", `${height}px`);
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(header);
    return () => observer.disconnect();
  });

  // Applies the stored or system theme before first paint, like the product sites.
  const themeScript = `<script>(function(){var m="system";try{var s=localStorage.getItem("superfunctions-landing-theme");if(s==="light"||s==="dark")m=s}catch(e){}var d=m==="dark"||(m==="system"&&matchMedia("(prefers-color-scheme: dark)").matches);document.documentElement.dataset.theme=d?"dark":"light";document.documentElement.dataset.themeMode=m})()<\/script>`;
</script>

<svelte:head>
  {@html themeScript}
  {#if !indexable}
    <meta name="robots" content="noindex, nofollow" />
  {/if}
</svelte:head>

<a class="rails-skip-link" href="#main_content">Skip to content</a>
<div class="rails-docs">
  <header class="rails-header" bind:this={header}>
    <div class="sf-frame sf-row">
      <div class="sf-rail" aria-hidden="true"></div>
      <div class="sf-body">
        <!-- The product name opens the product site on this origin; "Docs" opens the docs home. Links
             outside /docs belong to the product site, so they load as full pages. -->
        <span class="rails-brand">
          <a class="rails-brand-home" href="/" data-sveltekit-reload>
            <span class="rails-brand-mark" aria-hidden="true">ƒ</span>
            <span>{site.name}</span>
          </a>
          <a class="rails-brand-family" href="/docs">Docs</a>
        </span>
        <nav aria-label="Docs navigation">
          {#each links as link (link.href)}
            <a href={link.href} aria-current={current === link.href ? "page" : undefined}
              data-sveltekit-reload={isDocsPath(link.href) ? undefined : ""}>{link.label}</a>
          {/each}
          <a href={site.source} rel="noreferrer noopener">GitHub</a>
          {#if Search}<Search />{/if}
          <ThemeSwitcher />
        </nav>
      </div>
      <div class="sf-rail" aria-hidden="true"></div>
    </div>
  </header>
  <!-- Pages supply the <main> landmark: docsfn's DocsLayout renders its own. -->
  <div id="rails-main">
    {@render children()}
  </div>
  {#if showFooter}
    <footer class="rails-footer">
      <div class="sf-frame sf-row">
        <div class="sf-rail" aria-hidden="true"></div>
        <!-- The same footer as the product sites. -->
        <div class="sf-body">
          <p>
            <a href="/" data-sveltekit-reload>{host}</a>
            <span>Part of <a href="https://superfunctions.com">Superfunctions</a></span>
            <span>Built at <a href="https://21n.co" rel="noreferrer noopener">21n</a></span>
          </p>
        </div>
        <div class="sf-rail" aria-hidden="true"></div>
      </div>
    </footer>
  {/if}
</div>
