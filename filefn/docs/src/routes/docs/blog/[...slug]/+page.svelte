<script lang="ts">
  import BlogPost from "../../../../../../../scripts/docs-site/BlogPost.svelte";
  import type { PageData } from "./$types";
  let { data }: { data: PageData } = $props();
</script>

<BlogPost {data} />
