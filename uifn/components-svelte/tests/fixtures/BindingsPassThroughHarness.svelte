<script lang="ts">
  import { Checkbox } from '../../src/generated/checkbox/index.js';
  import { FileUpload } from '../../src/generated/file-upload/index.js';
  import { Input } from '../../src/generated/input/index.js';
  import { RadioGroup } from '../../src/generated/radio-group/index.js';
  import { Select } from '../../src/generated/select/index.js';
  import { Textarea } from '../../src/generated/textarea/index.js';
  import { Toggle } from '../../src/generated/toggle/index.js';

  let { bound = true }: { bound?: boolean } = $props();

  const items = [{ value: 'a', label: 'Alpha' }, { value: 'b', label: 'Beta' }];
  let input = $state<string | number | undefined>();
  let textarea = $state<string | undefined>();
  let checked = $state<boolean | 'indeterminate' | undefined>();
  let pressed = $state<boolean | undefined>();
  let radio = $state<any>();
  let select = $state<any>();
  let files = $state<any>();
  let element = $state<any>();

  function setAll(): void {
    input = 'set';
    textarea = 'set';
    checked = true;
    pressed = true;
    radio = 'b';
    select = 'b';
    files = [{ name: 'set.png', size: 1, type: 'image/png' }];
  }
</script>

{#if bound}
  <Input.Root bind:value={input} bind:ref={element} data-testid="input" />
  <Textarea.Root bind:value={textarea} data-testid="textarea" />
  <Checkbox.Root bind:checked><Checkbox.Control data-testid="checkbox" /></Checkbox.Root>
  <Toggle.Root bind:pressed data-testid="toggle">Toggle</Toggle.Root>
  <RadioGroup.Root bind:value={radio} {items}>
    {#each items as item (item.value)}<RadioGroup.ItemControl value={item.value} data-testid={`radio-${item.value}`} />{/each}
  </RadioGroup.Root>
  <Select.Root bind:value={select} {items}><Select.Native data-testid="select" /></Select.Root>
  <FileUpload.Root bind:files data-testid="files">
    <FileUpload.Status data-testid="files-status" />
    <FileUpload.ItemDelete value={0} data-testid="files-delete" />
  </FileUpload.Root>
{:else}
  <Input.Root data-testid="input" />
  <Textarea.Root data-testid="textarea" />
  <Checkbox.Root><Checkbox.Control data-testid="checkbox" /></Checkbox.Root>
  <Toggle.Root data-testid="toggle">Toggle</Toggle.Root>
{/if}
<button type="button" data-testid="set" onclick={setAll}>Set</button>
<output data-testid="state">{JSON.stringify({ input, textarea, checked, pressed, radio, select, files: files?.length })}</output>
<output data-testid="ref">{element?.tagName}</output>
