<script lang="ts" module>
  import type { Snippet } from 'svelte';
  import type { HTMLAttributes } from 'svelte/elements';
  import type { ComposedRecipeProps } from './items.js';

  export interface ComposedSwitchProps extends ComposedRecipeProps {
    /** Whether the switch is on. Bindable. */
    checked?: boolean;
    defaultChecked?: boolean;
    label?: string;
    /** Rich label in place of the plain text. */
    children?: Snippet;
    'aria-label'?: string;
    'aria-labelledby'?: string;
    'aria-describedby'?: string;
    disabled?: boolean;
    readOnly?: boolean;
    required?: boolean;
    name?: string;
    /** What the form sends when the switch is on (default `on`). */
    value?: string;
    form?: string;
    class?: string;
    onCheckedChange?: (checked: boolean) => void;
    onfocus?: HTMLAttributes<HTMLElement>['onfocus'];
    onblur?: HTMLAttributes<HTMLElement>['onblur'];
  }
</script>

<script lang="ts">
  import type { ComponentProps } from 'svelte';
  import type { SwitchRoot } from '@uifn/svelte/switch';
  import { Switch } from '../generated/switch/index.js';

  type Payload = Parameters<NonNullable<ComponentProps<typeof SwitchRoot>['render']>>[0];

  let {
    checked = $bindable(),
    defaultChecked = false,
    label, children,
    'aria-label': ariaLabel,
    'aria-labelledby': labelledby,
    'aria-describedby': describedby,
    disabled = false, readOnly = false, required = false,
    name, value, form, class: className, size, variant, density,
    onCheckedChange, onfocus, onblur,
  }: ComposedSwitchProps = $props();

  const recipe = $derived({ size, variant, density });
  // The switch controller reads these inputs only when it is created.
  const config = $derived(JSON.stringify([disabled, required, name, value]));
  let field = $state<HTMLElement | SVGElement | null>();

  $effect.pre(() => {
    if (checked === undefined) checked = defaultChecked;
  });

  function change(next: boolean): void {
    checked = next;
    onCheckedChange?.(next);
  }

  // The checkbox can belong to a form outside the label. Honour cancelled resets too.
  $effect(() => {
    const input = field;
    if (!(input instanceof HTMLInputElement)) return;
    const root = input.getRootNode();
    const timers = new Set<ReturnType<typeof setTimeout>>();
    const reset = (event: Event) => {
      if (event.target !== input.form) return;
      const finish = () => {
        if (field === input && !event.defaultPrevented && checked !== defaultChecked) change(defaultChecked);
      };
      queueMicrotask(() => {
        if (field !== input) return;
        if (event.eventPhase === Event.NONE) {
          finish();
          return;
        }
        // A real reset click can run microtasks between listeners.
        const timer = setTimeout(() => {
          timers.delete(timer);
          finish();
        });
        timers.add(timer);
      });
    };
    root.addEventListener('reset', reset, true);
    return () => {
      root.removeEventListener('reset', reset, true);
      timers.forEach((timer) => clearTimeout(timer));
    };
  });
</script>

{#key config}
  <Switch.Root
    {...recipe} class={className} {disabled} {required} {readOnly} {name} {value}
    checked={checked ?? defaultChecked} onCheckedChange={change}
  >
    {#snippet render({ props, action, actionParams }: Payload)}
      <!-- Keep the checkbox outside the label so its only labelled control is the switch button. -->
      <label {...props} use:action={actionParams}>
        <Switch.Control
          {...recipe}
          aria-label={ariaLabel}
          aria-labelledby={labelledby}
          aria-describedby={describedby}
          aria-readonly={readOnly || undefined}
          {onfocus}
          {onblur}
        >
          <Switch.Thumb {...recipe} />
        </Switch.Control>
        {#if children || label}
          <Switch.Label {...recipe}>{#if children}{@render children()}{:else}{label}{/if}</Switch.Label>
        {/if}
      </label>
      <Switch.HiddenInput {...recipe} {form} {disabled} bind:ref={field} />
    {/snippet}
  </Switch.Root>
{/key}
