<script lang="ts">
  import { ScrollArea } from '../../lib/index.js';

  let { dir }: { dir?: 'ltr' | 'rtl' } = $props();
</script>

<ScrollArea.Root {dir} data-testid="root" />
