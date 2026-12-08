<script lang="ts">
  import type { UIFnEnvironment } from '@uifn/core/environment';
  import { Field, Input, Textarea } from '../../lib/index.js';

  interface Props {
    control?: 'input' | 'textarea';
    invalid?: boolean;
    required?: boolean;
    withDescription?: boolean;
    withError?: boolean;
    controlId?: string;
    fieldControl?: 'before' | 'after';
    environment?: UIFnEnvironment;
  }

  let {
    control = 'input',
    invalid = false,
    required = false,
    withDescription = false,
    withError = false,
    controlId,
    fieldControl,
    environment,
  }: Props = $props();
</script>

<Field.Root {invalid} {required} {environment}>
  <Field.Label data-testid="label">Name</Field.Label>
  {#if fieldControl === 'before'}
    <Field.Control data-testid="field-control" />
  {/if}
  {#if control === 'input'}
    <Input.Root data-testid="control" id={controlId} />
  {:else}
    <Textarea.Root data-testid="control" id={controlId} />
  {/if}
  {#if fieldControl === 'after'}
    <Field.Control data-testid="field-control" />
  {/if}
  {#if withDescription}
    <Field.Description data-testid="description">Shown on your profile.</Field.Description>
  {/if}
  {#if withError}
    <Field.Error data-testid="error">Enter a name.</Field.Error>
  {/if}
</Field.Root>
