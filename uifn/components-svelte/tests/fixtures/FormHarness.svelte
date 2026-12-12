<script lang="ts">
  import { Combobox, Select } from '../../src/composed/index.js';

  let { nullable = true }: { nullable?: boolean } = $props();
  let role = $state<string | null>(null);
  let person = $state<string | null>(null);

  const roles = [
    { value: 'viewer', label: 'Viewer', disabled: true },
    { value: 'editor', label: 'Editor' },
    { value: 'owner', label: 'Owner', group: 'ungrouped-0' },
  ];
  const people = [{ value: 'ada', label: 'Ada Lovelace' }, { value: 'grace', label: 'Grace Hopper' }];
</script>

<form data-testid="form">
  <Select items={roles} bind:value={role} name="role" aria-label="Role" placeholder="Choose" {nullable} />
  <Combobox items={people} bind:value={person} name="person" aria-label="Person" {nullable} />
</form>
<output data-testid="role">{role ?? 'none'}</output>
<output data-testid="person">{person ?? 'none'}</output>
