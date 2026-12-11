<script lang="ts">
  import "../app.css";
  import DocsSiteSearch from "$lib/components/DocsSiteSearch.svelte";
  import { railsSite } from "$lib/rails-site";
  import { page } from "$app/stores";
  import type { Snippet } from "svelte";
  import RailsShell from "../../../../scripts/docs-site/rails/RailsShell.svelte";
  import type { LayoutData } from "./$types";

  let { data, children }: { data: LayoutData; children: Snippet } = $props();
</script>

<RailsShell site={railsSite} pathname={$page.url.pathname} hasApi={data.hasApi}
  search={DocsSiteSearch}
  topNav={data.source.config.navigation?.topNav}
  showFooter={data.source.config.site.showFooter !== false}
>
  {@render children()}
</RailsShell>
