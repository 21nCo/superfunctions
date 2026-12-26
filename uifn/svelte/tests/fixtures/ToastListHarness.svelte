<script lang="ts">
  import { Toast } from '../../lib/index.js';

  interface Props {
    toasts?: { id: string; title: string; politeness?: 'polite' | 'assertive'; duration?: number | null }[];
  }

  let { toasts = [] }: Props = $props();
</script>

<Toast.Viewport {toasts} limit={1} duration={null}>
  {#each toasts as toast (toast.id)}
    <Toast.Root value={toast.id} data-testid={toast.id}>
      <Toast.Title value={toast.id}>{toast.title}</Toast.Title>
    </Toast.Root>
  {/each}
</Toast.Viewport>
