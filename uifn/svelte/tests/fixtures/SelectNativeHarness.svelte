<script lang="ts">
  import { Select } from '../../lib/index.js';

  interface Props {
    multiple?: boolean;
    value?: string | string[] | null;
    nullable?: boolean;
    required?: boolean;
    disabled?: boolean;
    onValueChange?: (value: unknown) => void;
  }

  let { multiple = false, value = $bindable(), nullable, required = false, disabled = false, onValueChange }: Props = $props();

  const groups = [
    { label: 'Short', options: [{ value: '15', label: '15 minutes' }, { value: '30', label: '30 minutes' }] },
    { label: 'Long', options: [{ value: '60', label: '1 hour' }, { value: '120', label: '2 hours', disabled: true }] },
  ];
</script>

<form data-testid="form">
  <Select.Root {groups} {multiple} bind:value {nullable} {required} {disabled} name="duration" {onValueChange}>
    <Select.Label>Duration</Select.Label>
    <Select.Native data-testid="native" />
  </Select.Root>
</form>
