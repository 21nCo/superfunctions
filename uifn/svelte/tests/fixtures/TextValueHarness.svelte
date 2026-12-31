<script lang="ts">
  import { flushSync, type Component } from 'svelte';

  interface Props {
    /** The headless or the styled Root. */
    Control: Component<any>;
    element: 'input' | 'textarea';
    /** `none` gives no value, `spread` gives the field as one object the app rebuilds, `fixed` never takes an edit. */
    mode: 'bind' | 'value' | 'fixed' | 'none' | 'spread';
    text?: string | null;
    field?: Record<string, unknown>;
    /** The app draws the element itself and can swap it. */
    drawn?: boolean;
    /** The draw snippet leaves the textarea's reset default to the action. */
    defaultByAction?: boolean;
    /** What the app stores in its reset handler; `click` renders there, as the page does on a real click. */
    onReset?: { text: string | null | undefined; click: boolean };
    cancelReset?: boolean | (() => boolean);
    /** What the app makes of the text in its input handler. */
    take?: (text: string) => string | null | undefined;
    report?: (text: string) => void;
    /** With `bind`: the spelling the app listens with, in place of `oninput`. It reports the bound text. */
    listenWith?: string;
  }

  let { Control, element, mode, text: initial, field = {}, drawn = false, defaultByAction = false, onReset, cancelReset = false, take, report, listenWith }: Props = $props();
  // svelte-ignore state_referenced_locally
  let text = $state(initial);
  let invalid = $state(false);
  let node = $state(0);
  export const set = (next: string | null | undefined) => { text = next; };
  export const update = () => { invalid = !invalid; };
  export const swap = () => { node += 1; };
  export const setField = (next: Record<string, unknown>) => { field = next; };

  const oninput = (event: Event) => {
    const { value } = event.currentTarget as HTMLInputElement;
    if (mode === 'value') text = value;
    if (take) text = take(value);
    report?.(value);
  };
  const listener = () => report?.(text ?? '');
  // svelte-ignore state_referenced_locally
  const listeners = listenWith ? { [listenWith]: listenWith === 'on' ? { input: listener } : listener } : { oninput };
  const onreset = (event: Event) => {
    if (typeof cancelReset === 'function' ? cancelReset() : cancelReset) event.preventDefault();
    if (!onReset) return;
    text = onReset.text;
    if (onReset.click) flushSync();
  };
  const common = $derived({ ...field, value: undefined, 'aria-invalid': invalid, name: 'field', 'data-testid': 'field' });
</script>

{#snippet draw({ props, action, actionParams }: any)}
  {#key node}
    {#if element === 'input'}
      <input {...props} use:action={actionParams} />
    {:else if defaultByAction}
      {@const { defaultValue, ...elementProps } = props}
      <textarea {...elementProps} use:action={actionParams}></textarea>
    {:else}
      <textarea {...props} use:action={actionParams}></textarea>
    {/if}
  {/key}
{/snippet}

<form {onreset} data-testid="form">
  {#if mode === 'bind'}
    <Control {...field} aria-invalid={invalid} name="field" data-testid="field" bind:value={text} {...listeners} render={drawn ? draw : undefined} />
  {:else if mode === 'spread'}
    <Control {...common} {oninput} render={drawn ? draw : undefined} />
  {:else if mode === 'none'}
    <Control {...field} aria-invalid={invalid} name="field" data-testid="field" {oninput} render={drawn ? draw : undefined} />
  {:else}
    <Control {...field} aria-invalid={invalid} name="field" data-testid="field" value={text} {oninput} render={drawn ? draw : undefined} />
  {/if}
</form>
<output data-testid="app">{JSON.stringify(text ?? null)}</output>
