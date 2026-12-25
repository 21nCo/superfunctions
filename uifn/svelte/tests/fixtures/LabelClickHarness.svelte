<script lang="ts">
  import { Checkbox as HeadlessCheckbox, RadioGroup as HeadlessRadioGroup } from '../../lib/index.js';

  interface Props {
    /** The styled components' tests pass theirs. */
    Checkbox?: any;
    RadioGroup?: any;
    /** Where the hidden input sits: a click on label text reaches the first form control in the label. */
    inputFirst?: boolean;
    bound?: boolean;
    disabled?: boolean;
    readOnly?: boolean;
    checked?: boolean;
    radio?: string;
    onChecked?: (checked: unknown) => void;
    onRadio?: (value: unknown) => void;
  }

  let {
    Checkbox = HeadlessCheckbox, RadioGroup = HeadlessRadioGroup,
    inputFirst = true, bound = true, disabled = false, readOnly = false, checked, radio, onChecked, onRadio,
  }: Props = $props();

  const items = [{ value: 'a', label: 'Alpha' }, { value: 'b', label: 'Beta' }];
  // svelte-ignore state_referenced_locally
  let appChecked = $state<boolean | 'indeterminate' | undefined>(checked);
  // svelte-ignore state_referenced_locally
  let appRadio = $state<any>(radio);
</script>

{#snippet checkboxParts()}
  {#if inputFirst}<Checkbox.HiddenInput data-testid="checkbox-input" />{/if}
  <Checkbox.Control data-testid="checkbox-box" />
  <Checkbox.Label data-testid="checkbox-text">Agree</Checkbox.Label>
  {#if !inputFirst}<Checkbox.HiddenInput data-testid="checkbox-input" />{/if}
{/snippet}
{#snippet radioParts()}
  {#each items as item (item.value)}
    <RadioGroup.Item value={item.value}>
      {#if inputFirst}<RadioGroup.HiddenInput value={item.value} data-testid={`${item.value}-input`} />{/if}
      <RadioGroup.ItemControl value={item.value} data-testid={`${item.value}-box`} />
      <span data-testid={`${item.value}-text`}>{item.label}</span>
      {#if !inputFirst}<RadioGroup.HiddenInput value={item.value} data-testid={`${item.value}-input`} />{/if}
    </RadioGroup.Item>
  {/each}
{/snippet}

<form data-testid="form">
  {#if bound}
    <Checkbox.Root name="agree" {disabled} {readOnly} bind:checked={appChecked} onCheckedChange={onChecked}>{@render checkboxParts()}</Checkbox.Root>
    <RadioGroup.Root name="pick" {items} {disabled} {readOnly} bind:value={appRadio} onValueChange={onRadio}>{@render radioParts()}</RadioGroup.Root>
  {:else}
    <Checkbox.Root name="agree" defaultChecked={checked} {disabled} {readOnly} onCheckedChange={onChecked}>{@render checkboxParts()}</Checkbox.Root>
    <RadioGroup.Root name="pick" defaultValue={radio} {items} {disabled} {readOnly} onValueChange={onRadio}>{@render radioParts()}</RadioGroup.Root>
  {/if}
</form>
<output data-testid="app">{JSON.stringify([appChecked ?? null, appRadio ?? null])}</output>
