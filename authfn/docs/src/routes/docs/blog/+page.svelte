<script lang="ts">
  import BlogIndex from "../../../../../../scripts/docs-site/BlogIndex.svelte";
  import type { PageData } from "./$types";
  let { data }: { data: PageData } = $props();
</script>

<BlogIndex {data} />
