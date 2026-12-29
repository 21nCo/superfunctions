<script lang="ts" module>
  import type { Snippet } from 'svelte';
  import type { HTMLAttributes } from 'svelte/elements';
  import type { ComposedRecipeProps } from './items.js';

  export interface ComposedCheckboxProps extends ComposedRecipeProps {
    /** Whether the box is ticked. Bindable. */
    checked?: boolean | 'indeterminate';
    /** Whether the box starts ticked, when `checked` is not set. */
    defaultChecked?: boolean | 'indeterminate';
    /** The text beside the box; a click on it changes the box. For richer text, use children. */
    label?: string;
    /** Accessible name for a checkbox without text. */
    'aria-label'?: string;
    /** Ids of the app's own text that names the checkbox, in place of its label text. */
    'aria-labelledby'?: string;
    /** Ids of the app's own text that explains the checkbox. */
    'aria-describedby'?: string;
    disabled?: boolean;
    readOnly?: boolean;
    required?: boolean;
    name?: string;
    /** What the form sends while the box is ticked (default `on`). */
    value?: string;
    form?: string;
    class?: string;
    onCheckedChange?: (checked: boolean | 'indeterminate') => void;
    /** Called when the box gets or loses focus. */
    onfocus?: HTMLAttributes<HTMLElement>['onfocus'];
    onblur?: HTMLAttributes<HTMLElement>['onblur'];
    /** Richer label text, in place of `label`. */
    children?: Snippet;
    [key: string]: unknown;
  }
</script>

<script lang="ts">
  import { Checkbox } from '../generated/checkbox/index.js';

  let {
    checked = $bindable(),
    label,
    'aria-label': ariaLabel,
    'aria-labelledby': ariaLabelledby,
    'aria-describedby': ariaDescribedby,
    size,
    variant,
    density,
    class: className,
    onCheckedChange,
    onfocus,
    onblur,
    children,
    ...rest
  }: ComposedCheckboxProps = $props();

  const recipe = $derived({ size, variant, density });
  const instanceId = $props.id();
  const labelId = `${instanceId}-label`;
  const hasText = $derived(Boolean(children || label));

  function handleCheckedChange(next: boolean | 'indeterminate'): void {
    checked = next;
    onCheckedChange?.(next);
  }
</script>

<Checkbox.Root {...rest} {...recipe} class={className} {checked} onCheckedChange={handleCheckedChange}>
  <!-- First in the label, so that a click on the text reaches it, also before the scripts load. -->
  <Checkbox.HiddenInput {...recipe} />
  <Checkbox.Control
    {...recipe}
    aria-label={ariaLabel}
    aria-labelledby={ariaLabelledby || (hasText && !ariaLabel ? labelId : undefined)}
    aria-describedby={ariaDescribedby}
    {onfocus}
    {onblur}
  >
    <Checkbox.Indicator {...recipe} />
  </Checkbox.Control>
  {#if hasText}
    <Checkbox.Label {...recipe}>
      <!-- The label part keeps its own generated id. -->
      <span id={labelId}>{#if children}{@render children()}{:else}{label}{/if}</span>
    </Checkbox.Label>
  {/if}
</Checkbox.Root>
