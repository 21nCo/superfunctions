<script lang="ts">
  import { Select } from '../../lib/index.js';

  interface Props {
    value?: string | null;
    emptyItem?: boolean;
    nullable?: boolean;
    showOptions?: boolean;
    pearValue?: string;
  }

  let { value = $bindable(), emptyItem = false, nullable, showOptions = true, pearValue = 'pear' }: Props = $props();

  const items = $derived(emptyItem
    ? [{ id: 'none', value: '', label: 'None' }, { value: 'apple', label: 'Apple' }]
    : [{ value: 'apple', label: 'Apple' }, { value: 'pear', label: 'Pear' }]);
</script>

<form data-testid="form">
  {#if emptyItem}
    <Select.Root {items} bind:value name="fruit">
      <Select.Native data-testid="native" />
    </Select.Root>
  {:else}
    <Select.Root {items} bind:value {nullable} name="fruit">
      <Select.Native data-testid="native">
        {#if showOptions}
          <option value="apple">Apple</option>
          <option value={pearValue}>Pear</option>
        {/if}
      </Select.Native>
    </Select.Root>
  {/if}
</form>
