<script lang="ts" module>
  import type { ComponentProps, Snippet } from 'svelte';
  import type { HTMLAttributes } from 'svelte/elements';
  import type { FileUploadRoot } from '@uifn/svelte/file-upload';
  import type { ComposedRecipeProps } from './items.js';

  /** The chosen files; each one's `native` is the browser's `File`. */
  export type ComposedFiles = NonNullable<ComponentProps<typeof FileUploadRoot>['files']>;

  export interface ComposedFileUploadProps extends ComposedRecipeProps {
    /** The chosen files. Bindable. */
    files?: ComposedFiles;
    /** The button's text. For richer content, use children. */
    label?: string;
    /** Accessible name for a button without text, such as an icon button. */
    'aria-label'?: string;
    /** Ids of the app's own text that names the button, in place of its content. */
    'aria-labelledby'?: string;
    /** Ids of the app's own text that explains the button. */
    'aria-describedby'?: string;
    /** The file types to offer, as in a native file input: `image/*,.pdf`. */
    accept?: string;
    multiple?: boolean;
    maxFiles?: number;
    /** The largest size of one file, in bytes. */
    maxSize?: number;
    disabled?: boolean;
    required?: boolean;
    name?: string;
    form?: string;
    class?: string;
    onFilesChange?: (files: ComposedFiles) => void;
    /** Called when a choice is refused; the earlier files stay. */
    onReject?: (code: 'type' | 'size' | 'count') => void;
    /** Called when the button gets or loses focus. */
    onfocus?: HTMLAttributes<HTMLElement>['onfocus'];
    onblur?: HTMLAttributes<HTMLElement>['onblur'];
    /** Called when the pointer moves onto or off the button. */
    onpointerenter?: HTMLAttributes<HTMLElement>['onpointerenter'];
    onpointerleave?: HTMLAttributes<HTMLElement>['onpointerleave'];
    /** The button's content, in place of `label`. */
    children?: Snippet;
    [key: string]: unknown;
  }
</script>

<script lang="ts">
  import { FileUpload } from '../generated/file-upload/index.js';

  let {
    files = $bindable(),
    label,
    'aria-label': ariaLabel,
    'aria-labelledby': ariaLabelledby,
    'aria-describedby': ariaDescribedby,
    form,
    size,
    variant,
    density,
    class: className,
    onFilesChange,
    onfocus,
    onblur,
    onpointerenter,
    onpointerleave,
    'data-uifn-tooltip-trigger': tooltipTrigger,
    children,
    ...rest
  }: ComposedFileUploadProps = $props();

  const recipe = $derived({ size, variant, density });

  function handleFilesChange(next: ComposedFiles): void {
    files = next;
    onFilesChange?.(next);
  }
</script>

<FileUpload.Root {...rest} {...recipe} class={className} {files} onFilesChange={handleFilesChange}>
  <FileUpload.Input {...recipe} {form} />
  <!-- The root is a grid, which would stretch the button. It is wider than the button, so a tooltip belongs to the button. -->
  <FileUpload.Trigger
    {...recipe}
    style={{ justifySelf: 'start' }}
    aria-label={ariaLabel}
    aria-labelledby={ariaLabelledby}
    aria-describedby={ariaDescribedby}
    {onfocus}
    {onblur}
    {onpointerenter}
    {onpointerleave}
    data-uifn-tooltip-trigger={tooltipTrigger}
  >
    {#if children}{@render children()}{:else}{label}{/if}
  </FileUpload.Trigger>
</FileUpload.Root>
