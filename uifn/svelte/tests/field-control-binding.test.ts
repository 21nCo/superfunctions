import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/svelte';
import { tick } from 'svelte';
import FieldControlHarness from './fixtures/FieldControlHarness.svelte';
import { serverContainer, useSsrHarness } from './ssr-support';

const { renderSsr, hydrateStrict } = useSsrHarness('/tests/field-control-ssr-entry.ts', 'renderFieldControlSsr', FieldControlHarness);

afterEach(() => cleanup());

// A handoff runs through the field's bridge and then the control's, so allow a few rounds.
async function settle(): Promise<void> {
  for (let index = 0; index < 8; index += 1) {
    await tick();
    await Promise.resolve();
  }
}

function byTestId(id: string, scope: ParentNode = document): HTMLElement {
  const element = scope.querySelector<HTMLElement>(`[data-testid="${id}"]`);
  if (!element) throw new Error(`missing ${id}`);
  return element;
}

describe('Field labels the Input or Textarea inside it', () => {
  it.each(['input', 'textarea'] as const)('names the %s with the field label, without app-written ids', async (control) => {
    render(FieldControlHarness, { props: { control } });
    await settle();
    const element = byTestId('control');
    expect(element.tagName.toLowerCase()).toBe(control);
    expect(byTestId('label').getAttribute('for')).toBe(element.id);
    expect(screen.getByRole('textbox', { name: 'Name' })).toBe(element);
  });

  it.each(['input', 'textarea'] as const)('passes the field state and its rendered error to the %s', async (control) => {
    render(FieldControlHarness, { props: { control, invalid: true, required: true, withError: true } });
    await settle();
    const element = byTestId('control');
    const error = byTestId('error');
    expect(element.getAttribute('aria-invalid')).toBe('true');
    expect(element.hasAttribute('required')).toBe(true);
    expect(element.getAttribute('aria-describedby')).toBe(error.id);
    expect(element.getAttribute('aria-errormessage')).toBe(error.id);
  });

  it('names only the description and error parts that are rendered', async () => {
    const view = render(FieldControlHarness, { props: {} });
    await settle();
    expect(byTestId('control').hasAttribute('aria-describedby')).toBe(false);

    await view.rerender({ withDescription: true });
    await settle();
    expect(byTestId('control').getAttribute('aria-describedby')).toBe(byTestId('description').id);

    await view.rerender({ withDescription: true, invalid: true, withError: true });
    await settle();
    expect(byTestId('control').getAttribute('aria-describedby'))
      .toBe(`${byTestId('description').id} ${byTestId('error').id}`);

    await view.rerender({ withDescription: false, invalid: true, withError: true });
    await settle();
    expect(byTestId('control').getAttribute('aria-describedby')).toBe(byTestId('error').id);
  });

  it('keeps an explicit id on the control and points the label at it', async () => {
    const view = render(FieldControlHarness, { props: { controlId: 'customer-name' } });
    await settle();
    expect(byTestId('control').id).toBe('customer-name');
    expect(byTestId('label').getAttribute('for')).toBe('customer-name');
    expect(screen.getByRole('textbox', { name: 'Name' })).toBe(byTestId('control'));

    await view.rerender({ controlId: undefined });
    await settle();
    expect(byTestId('label').getAttribute('for')).toBe(byTestId('control').id);
    expect(byTestId('control').id).not.toBe('customer-name');
  });

  it('keeps the first control and warns about the second', async () => {
    const warn = vi.fn();
    render(FieldControlHarness, { props: { fieldControl: 'after', environment: { warn } } });
    await settle();
    const control = byTestId('control');
    expect(byTestId('label').getAttribute('for')).toBe(control.id);
    expect(byTestId('field-control').hasAttribute('id')).toBe(false);
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({
      code: 'UIFN_FIELD_CONTROL_DUPLICATE',
      details: { control: 'Input.Root', refused: 'Field.Control' },
    }));
  });

  it('leaves the field to a Field.Control rendered first', async () => {
    const warn = vi.fn();
    render(FieldControlHarness, { props: { fieldControl: 'before', environment: { warn } } });
    await settle();
    expect(byTestId('label').getAttribute('for')).toBe(byTestId('field-control').id);
    expect(byTestId('control').id).not.toBe(byTestId('field-control').id);
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({
      details: { control: 'Field.Control', refused: 'Input.Root' },
    }));
  });

  it('points the label at an explicit id on a Field.Control that owns the field', async () => {
    render(FieldControlHarness, { props: { fieldControl: 'before', fieldControlId: 'custom-control' } });
    await settle();
    expect(byTestId('field-control').id).toBe('custom-control');
    expect(byTestId('label').getAttribute('for')).toBe('custom-control');
  });

  it('keeps an app-supplied for on the label', async () => {
    render(FieldControlHarness, { props: { fieldControl: 'before', fieldControlId: 'wrapper-id', labelFor: 'native-id' } });
    await settle();
    expect(byTestId('label').getAttribute('for')).toBe('native-id');
  });

  it('warns on the console in development mode', async () => {
    const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    render(FieldControlHarness, { props: { fieldControl: 'after', environment: { mode: 'development' } } });
    await settle();
    expect(consoleWarn).toHaveBeenCalledWith(expect.stringContaining('Field.Control is not used as the Field\'s control'));
  });

  it('hands the field to a control that replaces the first one', async () => {
    const warn = vi.fn();
    const view = render(FieldControlHarness, { props: { required: true, invalid: true, withError: true, environment: { warn } } });
    await settle();

    await view.rerender({ control: 'textarea', required: true, invalid: true, withError: true, environment: { warn } });
    await settle();
    const textarea = byTestId('control');
    expect(textarea.tagName.toLowerCase()).toBe('textarea');
    expect(byTestId('label').getAttribute('for')).toBe(textarea.id);
    expect(textarea.hasAttribute('required')).toBe(true);
    expect(textarea.getAttribute('aria-describedby')).toBe(byTestId('error').id);

    await view.rerender({ control: 'textarea', required: true, invalid: true, withError: true, environment: { warn }, remountKey: 1 });
    await settle();
    expect(byTestId('control')).not.toBe(textarea);
    expect(byTestId('label').getAttribute('for')).toBe(byTestId('control').id);
    expect(screen.getByRole('textbox', { name: 'Name' })).toBe(byTestId('control'));
    expect(warn).not.toHaveBeenCalled();
  });

  it('hands the field to the input when a Field.Control rendered first goes away', async () => {
    const warn = vi.fn();
    const view = render(FieldControlHarness, { props: { fieldControl: 'before', environment: { warn } } });
    await settle();
    expect(byTestId('label').getAttribute('for')).toBe(byTestId('field-control').id);

    await view.rerender({ fieldControl: undefined });
    await settle();
    expect(document.querySelector('[data-testid="field-control"]')).toBeNull();
    expect(byTestId('label').getAttribute('for')).toBe(byTestId('control').id);
    expect(screen.getByRole('textbox', { name: 'Name' })).toBe(byTestId('control'));
  });

  it('keeps the field read-only when the control passes readonly={false}', async () => {
    render(FieldControlHarness, { props: { readOnly: true, controlReadonly: false } });
    await settle();
    expect(byTestId('control').hasAttribute('readonly')).toBe(true);
  });

  it.each(['hidden', 'HIDDEN'])('leaves the field to the visible control when a type=%j input comes first', async (hiddenType) => {
    const warn = vi.fn();
    render(FieldControlHarness, { props: { withHiddenInput: true, hiddenType, required: true, environment: { warn } } });
    await settle();
    expect(byTestId('label').getAttribute('for')).toBe(byTestId('control').id);
    expect(byTestId('control').hasAttribute('required')).toBe(true);
    expect(byTestId('hidden').id).not.toBe(byTestId('control').id);
    expect(warn).not.toHaveBeenCalled();
  });

  it('releases the field when the first input becomes hidden and claims it again when it stops', async () => {
    const view = render(FieldControlHarness, { props: { withHiddenInput: true, hiddenType: 'text' } });
    await settle();
    expect(byTestId('label').getAttribute('for')).toBe(byTestId('hidden').id);

    await view.rerender({ hiddenType: 'hidden' });
    await settle();
    expect(byTestId('label').getAttribute('for')).toBe(byTestId('control').id);

    // Turning visible again joins the end of the line; the current control keeps the field.
    await view.rerender({ hiddenType: 'text' });
    await settle();
    expect(byTestId('label').getAttribute('for')).toBe(byTestId('control').id);
  });

  it('reports a second control during a server render', () => {
    const warn = vi.fn();
    renderSsr({ fieldControl: 'after', environment: { warn } });
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({
      code: 'UIFN_FIELD_CONTROL_DUPLICATE',
      details: { control: 'Input.Root', refused: 'Field.Control' },
    }));
  });

  it.each(['input', 'textarea'] as const)('labels the %s in server output and keeps it through hydration', async (control) => {
    const props = { control, withDescription: true };
    const container = serverContainer(renderSsr(props));
    const label = byTestId('label', container);
    const element = byTestId('control', container);
    expect(label.getAttribute('for')).toBe(element.id);
    expect(element.getAttribute('aria-describedby')).toBe(byTestId('description', container).id);

    const { assertQuiet } = hydrateStrict(container, props);
    await settle();
    assertQuiet();
    expect(byTestId('control', container)).toBe(element);
    expect(label.getAttribute('for')).toBe(element.id);
    expect(screen.getByRole('textbox', { name: 'Name' })).toBe(element);
  });
});
