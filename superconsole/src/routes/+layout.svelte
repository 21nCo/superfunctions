<script lang="ts">
  import '../app.css';
  import '@uifn/components/styles.css';
  import OperatorShell from '$lib/components/OperatorShell.svelte';
  import type { LayoutData } from './$types';
  import type { Snippet } from 'svelte';

  let { data, children }: { data: LayoutData; children: Snippet } = $props();
</script>

<OperatorShell shell={data.shell} {children} />
