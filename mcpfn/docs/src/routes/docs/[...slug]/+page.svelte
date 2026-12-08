<script lang="ts">
  import { railsSite } from "$lib/rails-site";
  import RailsDocsPage from "../../../../../../scripts/docs-site/rails/RailsDocsPage.svelte";
  import type { PageData } from "./$types";

  let { data }: { data: PageData } = $props();
</script>

{#key data.rails.route}
  <RailsDocsPage site={railsSite} {data} />
{/key}
