<script lang="ts">
  import { flushSync } from 'svelte';
  import { Input, Textarea } from '../../lib/index.js';

  interface Props {
    control: 'input' | 'textarea';
    /** `props` passes the field's props by name, `spread` as one object the app rebuilds, `bind` also binds a value. */
    mode?: 'props' | 'spread' | 'bind';
    field?: { value?: string; defaultValue?: string };
    /** What the app stores in its own reset handler. */
    onResetSet?: string;
    /** What the app makes of each edit. */
    normalize?: (text: string) => string;
  }

  let { control, mode = 'props', field = {}, onResetSet, normalize }: Props = $props();
  const Control = $derived(control === 'input' ? Input.Root : Textarea.Root) as typeof Input.Root;
  let invalid = $state(true);
  // svelte-ignore state_referenced_locally
  let text = $state<string | number | undefined>(field.value);
  let form: HTMLFormElement;
  /** An app that saves often changes something on the page and resets the form at once. */
  const save = () => {
    invalid = !invalid;
    form.reset();
  };
  const onreset = () => {
    if (onResetSet === undefined) return;
    text = onResetSet;
    // On a real click the page renders between the listeners, before the browser resets the fields.
    flushSync();
  };
  const oninput = (event: Event) => {
    if (normalize) text = normalize((event.currentTarget as HTMLInputElement).value);
  };
  const spread = $derived({ ...field, 'aria-invalid': invalid });
</script>

<form bind:this={form} {onreset} data-testid="form">
  {#if mode === 'bind'}
    <Control defaultValue={field.defaultValue} bind:value={text} {oninput} aria-invalid={invalid} data-testid="field" />
  {:else if mode === 'spread'}
    <Control {...spread} data-testid="field" />
  {:else}
    <Control {...field} aria-invalid={invalid} data-testid="field" />
  {/if}
</form>
<button type="button" data-testid="update" onclick={() => (invalid = !invalid)}>Update</button>
<button type="button" data-testid="save" onclick={save}>Save</button>
<button type="button" data-testid="set" onclick={() => (text = 'set')}>Set</button>
<button type="button" data-testid="clear" onclick={() => (text = undefined)}>Clear</button>
<output data-testid="text">{text}</output>
