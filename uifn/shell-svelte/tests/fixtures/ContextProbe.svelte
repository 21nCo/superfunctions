<script lang="ts">
  import { getShellContext, type ShellContext } from '../../src/context.js';

  let { oncontext }: { oncontext: (context: ShellContext) => void } = $props();
  oncontext(getShellContext());
</script>
