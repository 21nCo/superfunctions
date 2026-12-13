<script lang="ts" module>
  import type { Snippet } from 'svelte';

  export interface ChoiceOption<T> {
    value: T;
    label: string;
  }
</script>

<script lang="ts" generics="T extends string | number">
  let {
    legend,
    options,
    value,
    variant = 'segmented',
    part,
    onchange,
    option,
  }: {
    legend: string;
    options: readonly ChoiceOption<T>[];
    /** The chosen value; none is checked when it is not one of the options. */
    value: T | undefined;
    /** `segmented` lays the options out in one row; `cards` wraps larger option cards. */
    variant?: 'segmented' | 'cards';
    /** Names the group in `data-uifn-settings-group`, such as `shape`. */
    part: string;
    onchange: (value: T) => void;
    /** Renders an option's content; the label text is still its accessible name. */
    option?: Snippet<[ChoiceOption<T>, boolean]>;
  } = $props();

  const uid = $props.id();
  const name = `uifn-settings-${uid}`;
  let group: HTMLFieldSetElement | undefined = $state();

  // The computed direction covers `dir` attributes and CSS `direction` alike; :dir() is the fallback for
  // environments that compute no direction.
  function isRtl(element: HTMLElement): boolean {
    const computed = getComputedStyle(element).direction;
    if (computed) return computed === 'rtl';
    try {
      return element.matches(':dir(rtl)');
    } catch {
      return false;
    }
  }

  // The radio group keyboard pattern, run here so every browser behaves the same: the arrow keys move to and
  // choose the next or previous option, wrapping, with left and right mirrored in right-to-left text; Home and
  // End choose the first and last.
  function keydown(event: KeyboardEvent, index: number): void {
    if (event.altKey || event.ctrlKey || event.metaKey || options.length === 0) return;
    const rtl = group ? isRtl(group) : false;
    const step: Record<string, number> = { ArrowDown: 1, ArrowUp: -1, ArrowRight: rtl ? -1 : 1, ArrowLeft: rtl ? 1 : -1 };
    let next: number;
    if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = options.length - 1;
    else if (event.key in step) next = (index + step[event.key] + options.length) % options.length;
    else return;
    event.preventDefault();
    const inputs = group?.querySelectorAll<HTMLInputElement>(`input[name="${name}"]`);
    inputs?.[next]?.focus();
    if (options[next].value !== value) onchange(options[next].value);
  }
</script>

<fieldset bind:this={group} data-uifn-settings-part="group" data-uifn-settings-group={part} data-variant={variant}>
  <legend data-uifn-settings-part="legend">{legend}</legend>
  <div data-uifn-settings-part="choices">
    {#each options as item, index (item.value)}
      {@const checked = item.value === value}
      <label data-uifn-settings-part="choice" data-checked={checked ? '' : undefined}>
        <!-- `form` names no form, so a surrounding form neither resets these radios nor submits them. -->
        <input
          type="radio"
          {name}
          form={`${name}-unowned`}
          value={String(item.value)}
          {checked}
          data-uifn-settings-part="choice-input"
          onchange={() => { if (item.value !== value) onchange(item.value); }}
          onkeydown={(event) => keydown(event, index)}
        />
        {#if option}
          {@render option(item, checked)}
        {:else}
          <span data-uifn-settings-part="choice-label">{item.label}</span>
        {/if}
      </label>
    {/each}
  </div>
</fieldset>
