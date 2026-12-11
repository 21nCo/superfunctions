<script lang="ts">
  import { Tabs } from '../../lib/index.js';
  import type { SveltePrimitiveRenderPayload } from '../../lib/index.js';

  interface Props {
    second?: boolean;
    onBridge?: (bridge: SveltePrimitiveRenderPayload['bridge']) => void;
  }

  let { second = false, onBridge }: Props = $props();
</script>

{#snippet root(payload: SveltePrimitiveRenderPayload)}
  {@const rootAction = payload.action}
  {@const _bridge = onBridge?.(payload.bridge)}
  <div use:rootAction={payload.actionParams}>
    <Tabs.List>
      <Tabs.Trigger value="one">One</Tabs.Trigger>
      {#if second}
        <Tabs.Trigger value="two">Two</Tabs.Trigger>
      {/if}
    </Tabs.List>
    <Tabs.Content value="one">First</Tabs.Content>
  </div>
{/snippet}

<Tabs.Root value="one" render={root} />
