<script lang="ts">
  import { Checkbox, FileUpload, Input, RadioGroup, Textarea } from '@uifn/svelte';

  const items = [{ value: 'a', label: 'Alpha' }, { value: 'b', label: 'Beta' }];
  let date = $state<string | number | undefined>('');
  let amount = $state<string | number | undefined>(5);
  let text = $state<string | number | undefined>('abcdef');
  let area = $state<string | undefined>('abcdef');
  let bio = $state<string | undefined>('original');
  // Text that starts without a value and that the app clears again.
  const noMemos = { Draft: undefined, Plan: undefined, Remark: null, Topic: undefined, Title: undefined, Code: null };
  let memos = $state<Record<keyof typeof noMemos, any>>({ ...noMemos });
  const edit = (name: keyof typeof noMemos) => (event: Event) => { memos[name] = (event.currentTarget as HTMLInputElement).value; };
  let invalid = $state(false);
  let agree = $state<boolean | 'indeterminate' | undefined>(false);
  let pick = $state<any>('a');
  let files = $state.raw<any>();
  let reports = $state<string[]>([]);
  let sent = $state('');

  const names = (list: readonly { name: string }[] | undefined) => (list ?? []).map(({ name }) => name);
  function submit(event: SubmitEvent) {
    event.preventDefault();
    const data = new FormData(event.currentTarget as HTMLFormElement);
    sent = JSON.stringify([...data].map(([name, value]) => [name, typeof value === 'string' ? value : value.name]));
  }
</script>

<form onsubmit={submit} onreset={() => { bio = 'original'; memos = { ...noMemos }; }}>
  <Input.Root type="date" aria-label="Date" bind:value={date} />
  <Input.Root type="number" step="any" aria-label="Amount" bind:value={amount} />
  <Input.Root aria-label="Text" bind:value={text} />
  <Textarea.Root aria-label="Area" bind:value={area} />
  <Textarea.Root aria-label="Note" defaultValue="start" {invalid} />
  <Input.Root aria-label="Nick" defaultValue="start" {invalid} />
  <Textarea.Root aria-label="Reply" value="shown" defaultValue="reset" {invalid} />
  <Textarea.Root aria-label="Bio" bind:value={bio} {invalid} />
  <Textarea.Root name="Draft" aria-label="Draft" value={memos.Draft} oninput={edit('Draft')} {invalid} />
  <Textarea.Root name="Plan" aria-label="Plan" defaultValue="start" bind:value={memos.Plan} {invalid} />
  <Textarea.Root name="Remark" aria-label="Remark" bind:value={memos.Remark} {invalid} />
  <Input.Root name="Topic" aria-label="Topic" defaultValue="start" bind:value={memos.Topic} {invalid} />
  <Input.Root name="Title" aria-label="Title" defaultValue="start" value={memos.Title} oninput={edit('Title')} {invalid} />
  <Input.Root name="Code" aria-label="Code" defaultValue="start" bind:value={memos.Code} {invalid} />
  <Checkbox.Root name="agree" bind:checked={agree} onCheckedChange={(next) => reports.push(`agree ${next}`)}>
    <Checkbox.HiddenInput /><Checkbox.Control data-testid="agree-box">box</Checkbox.Control> <Checkbox.Label>I agree</Checkbox.Label>
  </Checkbox.Root>
  <RadioGroup.Root name="pick" {items} bind:value={pick} onValueChange={(next) => reports.push(`pick ${next}`)}>
    {#each items as { value, label } (value)}
      <RadioGroup.Item {value}><RadioGroup.HiddenInput {value} /><RadioGroup.ItemControl {value} data-testid={`pick-${value}`}>o</RadioGroup.ItemControl> <span>{label}</span></RadioGroup.Item>
    {/each}
  </RadioGroup.Root>
  <RadioGroup.Root name="fixed" {items} value="a" readOnly>
    {#each items as { value, label } (value)}
      <RadioGroup.Item {value}><RadioGroup.HiddenInput {value} data-testid={`fixed-${value}`} /><RadioGroup.ItemControl {value}>o</RadioGroup.ItemControl> <span>Fixed {label}</span></RadioGroup.Item>
    {/each}
  </RadioGroup.Root>
  <FileUpload.Root name="attachment" bind:files onFilesChange={(next) => reports.push(`files ${names(next)}`)}>
    <FileUpload.Input data-testid="file-input" />
    <FileUpload.Trigger>Choose a file</FileUpload.Trigger>
  </FileUpload.Root>
  <button>Send</button>
  <button type="reset">Start over</button>
  <button type="button" onclick={() => { invalid = !invalid; }}>Check</button>
  <button type="button" onclick={() => { memos = { ...noMemos }; }}>Clear</button>
</form>
<output data-testid="app">{JSON.stringify({ date, amount, text, area, bio, memos, agree, pick, files: names(files) })}</output>
<output data-testid="reports">{JSON.stringify(reports)}</output>
<output data-testid="sent">{sent}</output>
