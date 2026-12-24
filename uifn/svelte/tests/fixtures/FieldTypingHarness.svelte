<script lang="ts">
  import { Input, Textarea } from '../../lib/index.js';

  interface Props {
    control?: 'input' | 'textarea';
    /** `bind` uses bind:value; `value` passes value and takes the text back in oninput. */
    mode?: 'bind' | 'value';
    type?: string;
    initial?: string;
    /** What the app makes of each edit before it stores it. */
    normalize?: (text: string) => string;
    /** What the Reset button stores. */
    resetTo?: () => string | number | undefined;
    defaultValue?: string;
  }

  let { control = 'input', mode = 'bind', type = 'text', initial = '', normalize, resetTo = () => 'reset', defaultValue }: Props = $props();
  // svelte-ignore state_referenced_locally
  let text = $state<string | number | undefined>(initial);
  const Control = $derived(control === 'input' ? Input.Root : Textarea.Root) as typeof Input.Root;
  const native = $derived({ defaultValue, ...(control === 'input' ? { type } : {}) });
  const store = (event: Event) => {
    const next = (event.currentTarget as HTMLInputElement).value;
    text = normalize ? normalize(next) : next;
  };
</script>

{#if mode === 'bind'}
  <Control {...native} bind:value={text} oninput={normalize ? store : undefined} data-testid="field" />
{:else}
  <Control {...native} value={text} oninput={store} data-testid="field" />
{/if}
<output data-testid="text">{text}</output>
<button type="button" data-testid="reset" onclick={() => (text = resetTo())}>Reset</button>
