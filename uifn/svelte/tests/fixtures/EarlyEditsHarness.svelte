<script lang="ts">
  import { Checkbox, Input, RadioGroup, Select, Textarea } from '../../lib/index.js';

  interface Props {
    /** Props for the Input, such as its type. */
    input?: Record<string, unknown>;
    text?: string;
    area?: string;
    checked?: boolean;
    radio?: string;
    select?: string;
    readOnly?: boolean;
    /** Without binding the controls keep their own state and only report. */
    bound?: boolean;
    /** The app draws the element of the unbound Input itself. */
    rendered?: boolean;
    report?: (control: string, value: unknown) => void;
  }

  let {
    input = {}, text = 'stored', area = 'stored', checked = false, radio = 'a', select = 'a', readOnly = false, bound = true, rendered = false, report,
  }: Props = $props();

  const items = [{ value: 'a', label: 'Alpha' }, { value: 'b', label: 'Beta' }];
  // svelte-ignore state_referenced_locally
  let app = $state<any>({ text, area, checked, radio, select });
  const typed = (control: string) => (event: Event) => report?.(control, (event.currentTarget as HTMLInputElement).value);
  const told = (control: string) => (value: unknown) => report?.(control, value);
</script>

{#snippet radios()}
  {#each items as item (item.value)}
    <RadioGroup.Item value={item.value}>
      <RadioGroup.HiddenInput value={item.value} data-testid={`radio-${item.value}`} />
      <RadioGroup.ItemControl value={item.value} data-testid={`radio-box-${item.value}`} />
    </RadioGroup.Item>
  {/each}
{/snippet}
{#snippet box()}
  <Checkbox.HiddenInput data-testid="checked" />
  <Checkbox.Control data-testid="checked-box" />
{/snippet}

<form data-testid="form">
  {#if bound}
    <Input.Root {...input} name="text" bind:value={app.text} oninput={typed('text')} data-testid="text" />
    <Textarea.Root name="area" bind:value={app.area} oninput={typed('area')} data-testid="area" />
    <Checkbox.Root name="checked" {readOnly} bind:checked={app.checked} onCheckedChange={told('checked')}>{@render box()}</Checkbox.Root>
    <RadioGroup.Root name="radio" {items} {readOnly} bind:value={app.radio} onValueChange={told('radio')}>{@render radios()}</RadioGroup.Root>
    <Select.Root name="select" {items} bind:value={app.select} onValueChange={told('select')}><Select.Native data-testid="select" /></Select.Root>
  {:else}
    {#if rendered}
      <Input.Root {...input} name="text" defaultValue={text} oninput={typed('text')} data-testid="text">
        {#snippet render({ props, action, actionParams }: any)}<input {...props} use:action={actionParams} />{/snippet}
      </Input.Root>
    {:else}
      <Input.Root {...input} name="text" defaultValue={text} oninput={typed('text')} data-testid="text" />
    {/if}
    <Textarea.Root name="area" defaultValue={area} oninput={typed('area')} data-testid="area" />
    <Checkbox.Root name="checked" defaultChecked={checked} onCheckedChange={told('checked')}>{@render box()}</Checkbox.Root>
    <RadioGroup.Root name="radio" {items} defaultValue={radio} onValueChange={told('radio')}>{@render radios()}</RadioGroup.Root>
    <Select.Root name="select" {items} defaultValue={select} onValueChange={told('select')}><Select.Native data-testid="select" /></Select.Root>
  {/if}
</form>
<output data-testid="app">{JSON.stringify(app)}</output>
