<script lang="ts">
  import { Input as StyledInput } from '@uifn/components-svelte/input';
  import { Textarea as StyledTextarea } from '@uifn/components-svelte/textarea';
  import { Input, Textarea } from '@uifn/svelte';

  const kinds = [
    { kind: 'headless', Area: Textarea.Root, Line: Input.Root },
    { kind: 'styled', Area: StyledTextarea.Root, Line: StyledInput.Root },
  ] as const;
  // `bound` and `taken` start with a text; the drafts start without a value and have a defaultValue.
  const start = () => Object.fromEntries(kinds.flatMap(({ kind }) => [
    [`${kind} bound`, 'abcdef'], [`${kind} taken`, 'abcdef'], [`${kind} draft`, undefined], [`${kind} line`, undefined],
  ])) as Record<string, any>;
  let texts = $state(start());
  let invalid = $state(false);
  let onReset = $state('nothing');

  const store = (text: string | undefined) => { for (const name of Object.keys(texts)) texts[name] = text; };
  const onreset = () => {
    if (onReset === 'clear') store(undefined);
    if (onReset === 'store') store('stored');
  };
</script>

<form {onreset}>
  {#each kinds as { kind, Area, Line } (kind)}
    <Area name={`${kind} bound`} aria-label={`${kind} bound`} aria-invalid={invalid} bind:value={texts[`${kind} bound`]} />
    <Area
      name={`${kind} taken`} aria-label={`${kind} taken`} aria-invalid={invalid} value={texts[`${kind} taken`]}
      oninput={(event: Event) => { texts[`${kind} taken`] = (event.currentTarget as HTMLTextAreaElement).value; }}
    />
    <Area name={`${kind} draft`} aria-label={`${kind} draft`} aria-invalid={invalid} defaultValue="start" bind:value={texts[`${kind} draft`]} />
    <Line name={`${kind} line`} aria-label={`${kind} line`} aria-invalid={invalid} defaultValue="start" bind:value={texts[`${kind} line`]} />
  {/each}
  <button type="reset">Start over</button>
</form>
<button type="button" onclick={() => store(undefined)}>Clear</button>
<button type="button" onclick={() => { invalid = !invalid; }}>Update</button>
<button type="button" onclick={() => { onReset = 'clear'; }}>Clear on reset</button>
<button type="button" onclick={() => { onReset = 'store'; }}>Store on reset</button>
<output data-testid="app">{JSON.stringify(texts)}</output>
