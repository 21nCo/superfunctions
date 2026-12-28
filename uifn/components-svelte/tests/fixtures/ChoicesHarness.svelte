<script lang="ts">
  import { Checkbox, FileUpload, RadioGroup, type ComposedFiles } from '../../src/composed/index.js';

  interface Props {
    bound?: boolean;
    disabled?: boolean;
    rich?: boolean;
    onChecked?: (checked: unknown) => void;
    onRegion?: (value: unknown) => void;
    onFiles?: (files: ComposedFiles) => void;
  }

  let { bound = true, disabled = false, rich = false, onChecked, onRegion, onFiles }: Props = $props();

  const regions = [
    { value: 'eu', label: 'Europe' },
    { value: 'us', label: 'United States' },
    { value: 'moon', label: 'Moon', disabled: true },
  ];
  let checked = $state<boolean | 'indeterminate'>(false);
  let region = $state<string | null>('eu');
  let files = $state.raw<ComposedFiles>([]);

  function setAll(): void {
    checked = true;
    region = 'us';
    files = [{ name: 'set.pdf', size: 1, type: 'application/pdf' }];
  }
</script>

{#snippet terms()}I accept the <b data-testid="terms">terms</b>{/snippet}
{#snippet choice(entry: { label: string })}<b>{entry.label}!</b>{/snippet}
{#snippet icon()}<svg aria-hidden="true" width="16" height="16"></svg>{/snippet}

<form data-testid="form">
  {#if rich}
    <Checkbox name="agree" size="sm">{@render terms()}</Checkbox>
    <Checkbox aria-label="Select row" size="sm" />
    <RadioGroup items={regions} name="region" aria-label="Region" item={choice} size="sm" />
    <FileUpload name="proof" aria-label="Attach a file" size="sm">{@render icon()}</FileUpload>
  {:else if bound}
    <Checkbox label="Agree" name="agree" value="yes" required {disabled} bind:checked onCheckedChange={onChecked} />
    <RadioGroup items={regions} label="Region" name="region" required {disabled} bind:value={region} onValueChange={onRegion} />
    <FileUpload label="Add proof" name="proof" accept=".pdf" multiple required {disabled} bind:files onFilesChange={onFiles} />
  {:else}
    <Checkbox label="Agree" name="agree" onCheckedChange={onChecked} />
    <RadioGroup items={regions} label="Region" name="region" defaultValue="eu" onValueChange={onRegion} />
    <FileUpload label="Add proof" name="proof" onFilesChange={onFiles} />
  {/if}
</form>
<button type="button" data-testid="set" onclick={setAll}>Set</button>
<output data-testid="app">{JSON.stringify([checked, region, files.map(({ name }) => name)])}</output>
