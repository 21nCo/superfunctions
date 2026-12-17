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
    readOnly?: boolean;
    controlReadonly?: boolean;
    remountKey?: number;
    withHiddenInput?: boolean;
    hiddenType?: string;
    fieldControlId?: string;
    labelFor?: string;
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
    readOnly = false,
    controlReadonly,
    remountKey = 0,
    withHiddenInput = false,
    hiddenType = 'hidden',
    fieldControlId,
    labelFor,
  }: Props = $props();
</script>

<Field.Root {invalid} {required} {readOnly} {environment}>
  <Field.Label data-testid="label" for={labelFor}>Name</Field.Label>
  {#if fieldControl === 'before'}
    <Field.Control data-testid="field-control" id={fieldControlId} />
  {/if}
  {#if withHiddenInput}
    <Input.Root type={hiddenType} name="token" value="test-token" data-testid="hidden" />
  {/if}
  {#key remountKey}
    {#if control === 'input'}
      <Input.Root data-testid="control" id={controlId} readonly={controlReadonly} />
    {:else}
      <Textarea.Root data-testid="control" id={controlId} readonly={controlReadonly} />
    {/if}
  {/key}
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
