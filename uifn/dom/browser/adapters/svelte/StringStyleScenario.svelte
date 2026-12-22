<script lang="ts">
  import { Tabs } from '@uifn/svelte';

  let revision = $state(0);
</script>

<Tabs.Root items={['shorthand', 'overridden']} defaultValue="shorthand">
  <Tabs.List aria-label="String styles">
    <Tabs.Trigger value="shorthand" data-revision={revision} style="--gap: 8px; --other-gap: 20px; box-sizing: border-box; padding: var(--gap)">Shorthand</Tabs.Trigger>
    <Tabs.Trigger value="overridden" data-revision={revision} style="--gap: 8px; --other-gap: 20px; box-sizing: border-box; padding: var(--gap); padding-left: 3px">Overridden</Tabs.Trigger>
  </Tabs.List>
</Tabs.Root>
<button type="button" onclick={() => { revision += 1; }}>Update parts</button>
