<script lang="ts">
  import Search from "@site/docs-search";
  import { docsSearchAdapter } from "$lib/docs-search";
</script>

<Search searchAdapters={[docsSearchAdapter]} emptyMessage="No results found." />
