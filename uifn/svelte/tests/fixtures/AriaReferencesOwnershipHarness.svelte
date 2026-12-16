<script lang="ts">
  import { Accordion, Dialog, Field, NumberInput } from '../../lib/index.js';

  interface Props {
    withHelp?: boolean;
    descriptionId?: string;
  }

  let { withHelp = false, descriptionId }: Props = $props();
</script>

<Accordion.Root type="multiple" value={['one']}>
  <Accordion.Item value="one">
    <Accordion.Header value="one">
      <Accordion.Trigger value="one" data-testid="accordion-trigger">Section</Accordion.Trigger>
    </Accordion.Header>
    <Accordion.Content value="one" data-testid="accordion-content" aria-label="Details">Body</Accordion.Content>
  </Accordion.Item>
</Accordion.Root>

<Dialog.Root>
  <Dialog.Trigger data-testid="dialog-trigger" aria-controls="app-panel">Open</Dialog.Trigger>
</Dialog.Root>

<Dialog.Root environment={{ scopeId: 'focus', hydrationSeed: 'focus' }} initialFocusId="dialog-content-dialog-focus">
  <Dialog.Trigger data-testid="focus-dialog-trigger">Open</Dialog.Trigger>
</Dialog.Root>

<NumberInput.Root descriptionId="late-help other-help">
  <NumberInput.Control>
    <NumberInput.Input data-testid="number-input" />
  </NumberInput.Control>
</NumberInput.Root>
{#if withHelp}
  <p id="late-help">Whole numbers only.</p>
  <p id="other-help">Up to 99.</p>
{/if}

<Field.Root>
  <Field.Label>Name</Field.Label>
  <Field.Control data-testid="field-control" />
  <Field.Description id={descriptionId} data-testid="field-description">Shown on your profile.</Field.Description>
</Field.Root>
