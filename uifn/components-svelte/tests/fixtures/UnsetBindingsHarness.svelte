<script lang="ts">
  import { Combobox, Dialog, Menu, Select, Tabs, Tooltip } from '../../src/composed/index.js';
  import type { ComposedTab } from '../../src/composed/index.js';

  let value = $state<string | null | undefined>();
  let open = $state<boolean | undefined>();
  let dialogOpen = $state<boolean | undefined>();
  let tab = $state<string | undefined>();
  let tabs = $state<ComposedTab[]>([{ value: 'one', label: 'One' }]);
  const items = [{ value: 'a', label: 'Alpha' }];
</script>

<Select {items} bind:value bind:open aria-label="Unset select" />
<Combobox {items} bind:value aria-label="Unset combobox" />
{#snippet menuTrigger()}<svg aria-hidden="true" width="8" height="8"></svg>Snippet menu{/snippet}
<Menu {items} trigger="Unset menu" />
<Menu {items} trigger={menuTrigger} />
<Dialog title="Unset dialog" trigger="Open unset" bind:open={dialogOpen} />
<Tooltip content="Unset tip" aria-label="Unset tip trigger" />
<Tabs {tabs} bind:value={tab} aria-label="Unset tabs" />
<button type="button" data-testid="empty" onclick={() => (tabs = [])}>Empty</button>
<button type="button" data-testid="disable" onclick={() => (tabs = tabs.map((entry) => ({ ...entry, disabled: true })))}>Disable</button>
<button type="button" data-testid="reload" onclick={() => (tabs = [{ value: 'two', label: 'Two' }])}>Reload</button>
<output data-testid="tab">{tab ?? 'none'}</output>
