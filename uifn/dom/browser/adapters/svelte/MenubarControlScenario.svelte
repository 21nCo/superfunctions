<script lang="ts">
  import { Menubar } from '@uifn/svelte';

  const items = [
    { id: 'file' }, { id: 'new', parentId: 'file' }, { id: 'save', parentId: 'file' },
    { id: 'locked', parentId: 'file', disabled: true },
  ];
  let events = $state<string[]>([]);
</script>

<Menubar.Root {items} aria-label="Commands" onItemSelect={(event: { value: string }) => events.push(`select ${event.value}`)}>
  <Menubar.Menu value="file">
    <Menubar.Trigger value="file">File</Menubar.Trigger>
    <Menubar.Content value="file">
      <Menubar.Item value="new">New <button type="button" onclick={() => events.push('pin new')}>Pin</button></Menubar.Item>
      <Menubar.Item value="save">Save</Menubar.Item>
      <Menubar.Item value="locked">Locked</Menubar.Item>
    </Menubar.Content>
  </Menubar.Menu>
</Menubar.Root>
<output data-scenario-value>{events.join(', ')}</output>
