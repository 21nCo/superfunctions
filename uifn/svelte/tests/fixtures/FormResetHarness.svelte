<script lang="ts">
  import { flushSync } from 'svelte';
  import { Input, Textarea } from '../../lib/index.js';

  interface Props {
    control: 'input' | 'textarea';
    /** `props` passes the field's props by name, `spread` as one object the app rebuilds, `bind` also binds a value, `oninput` stores each edit. */
    mode?: 'props' | 'spread' | 'bind' | 'oninput';
    field?: { value?: string | null; defaultValue?: string | number | null; type?: string };
    /** What the app stores in its own reset handler. */
    onResetSet?: string | null;
    /** The app stores nothing (`undefined`) in its own reset handler. */
    clearOnReset?: boolean;
    /** Whether the reset is a real click; `form.reset()` lets the page render only afterwards. */
    clicked?: boolean;
    /** What the app makes of each edit. */
    normalize?: (text: string) => string;
  }

  let { control, mode = 'props', field = {}, onResetSet, clearOnReset, clicked = true, normalize }: Props = $props();
  const Control = $derived(control === 'input' ? Input.Root : Textarea.Root) as typeof Input.Root;
  let invalid = $state(true);
  // svelte-ignore state_referenced_locally
  let text = $state<string | number | null | undefined>(field.value);
  const onreset = () => {
    if (onResetSet === undefined && !clearOnReset) return;
    text = onResetSet;
    if (!clicked) return;
    // On a real click the page renders between the listeners, before the browser resets the fields.
    flushSync();
  };
  const oninput = (event: Event) => {
    if (mode === 'oninput') text = (event.currentTarget as HTMLInputElement).value;
    if (normalize) text = normalize((event.currentTarget as HTMLInputElement).value);
  };
  const spread = $derived({ ...field, 'aria-invalid': invalid });
</script>

<form {onreset} data-testid="form">
  {#if mode === 'bind'}
    <Control type={field.type} defaultValue={field.defaultValue as string} bind:value={text as string} {oninput} aria-invalid={invalid} name="field" data-testid="field" />
  {:else if mode === 'oninput'}
    <Control type={field.type} defaultValue={field.defaultValue as string} value={text as string} {oninput} aria-invalid={invalid} name="field" data-testid="field" />
  {:else if mode === 'spread'}
    <Control {...spread as object} name="field" data-testid="field" />
  {:else}
    <Control {...field as object} aria-invalid={invalid} name="field" data-testid="field" />
  {/if}
</form>
<button type="button" data-testid="update" onclick={() => (invalid = !invalid)}>Update</button>
<button type="button" data-testid="set" onclick={() => (text = 'set')}>Set</button>
<button type="button" data-testid="clear" onclick={() => (text = undefined)}>Clear</button>
<button type="button" data-testid="null" onclick={() => (text = null)}>Null</button>
<output data-testid="text">{text}</output>
