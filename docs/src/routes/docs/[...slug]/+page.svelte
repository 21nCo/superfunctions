<script lang="ts">
  import { railsSite } from "$lib/rails-site";
  import MermaidDiagram from "$lib/components/MermaidDiagram.svelte";
  import RailsDocsPage from "../../../../../scripts/docs-site/rails/RailsDocsPage.svelte";
  import type { PageData } from "./$types";

  let { data }: { data: PageData } = $props();
</script>

<RailsDocsPage site={railsSite} {data} renderMermaid={MermaidDiagram} />
