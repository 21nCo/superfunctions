import { createSignal, Show } from 'solid-js';
import { render } from 'solid-js/web';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Select } from '../index.js';

const disposers: Array<() => void> = [];
afterEach(() => {
  disposers.splice(0).forEach((dispose) => dispose());
  document.body.replaceChildren();
});

async function settle(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

const groups = [
  { label: 'Short', options: [{ value: '15', label: '15 minutes' }, { value: '30', label: '30 minutes' }] },
  { label: 'Long', options: [{ value: '60', label: '1 hour' }] },
];

describe('Solid Select.Native', () => {
  it('keeps its option nodes when the selection changes', async () => {
    const host = document.createElement('div');
    document.body.append(host);
    disposers.push(render(() => (
      <Select groups={groups} defaultValue="30" name="duration">
        <Select.Native data-testid="native" />
      </Select>
    ), host));
    await settle();
    const select = host.querySelector<HTMLSelectElement>('[data-testid="native"]')!;
    const before = [...select.options];
    select.value = '60';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    await settle();
    select.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    await settle();
    expect(select.value).toBe('60');
    expect([...select.options]).toEqual(before);
    expect([...select.options].every((option, index) => option === before[index])).toBe(true);
  });


  it('lets a form that submits on change read the choice of a controlled select', async () => {
    const host = document.createElement('div');
    document.body.append(host);
    const submitted: string[][] = [];
    const [value, setValue] = createSignal<string | null>('30');
    disposers.push(render(() => (
      <form data-testid="form" onChange={(event) => submitted.push(new FormData(event.currentTarget).getAll('duration') as string[])}>
        <Select groups={groups} value={value()} onValueChange={(next) => queueMicrotask(() => setValue(typeof next === "string" ? next : null))} name="duration">
          <Select.Native data-testid="native" />
        </Select>
      </form>
    ), host));
    await settle();
    const select = host.querySelector<HTMLSelectElement>('[data-testid="native"]')!;
    select.value = '60';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    expect(submitted).toEqual([['60']]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    await settle();
    expect(select.value).toBe('60');
  });

  it('renders options and optgroups and follows the selection', async () => {
    const onValueChange = vi.fn();
    const host = document.createElement('div');
    document.body.append(host);
    disposers.push(render(() => (
      <Select groups={groups} defaultValue="30" onValueChange={onValueChange} name="duration">
        <Select.Label>Duration</Select.Label>
        <Select.Native data-testid="native" />
      </Select>
    ), host));
    await settle();
    const select = host.querySelector<HTMLSelectElement>('[data-testid="native"]')!;
    expect([...select.querySelectorAll('optgroup')].map((group) => group.label)).toEqual(['Short', 'Long']);
    expect(select.value).toBe('30');

    select.value = '60';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    await settle();
    expect(onValueChange).toHaveBeenCalledWith('60');
    expect(select.value).toBe('60');
  });

  it('returns to the default selection on form reset', async () => {
    const host = document.createElement('div');
    document.body.append(host);
    disposers.push(render(() => (
      <form data-testid="form">
        <Select groups={groups} defaultValue="30" name="duration">
          <Select.Native data-testid="native" />
        </Select>
      </form>
    ), host));
    await settle();
    const form = host.querySelector<HTMLFormElement>('[data-testid="form"]')!;
    const select = host.querySelector<HTMLSelectElement>('[data-testid="native"]')!;
    select.value = '15';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    await settle();
    expect(select.value).toBe('15');
    form.reset();
    await settle();
    expect(select.value).toBe('30');
    expect(new FormData(form).get('duration')).toBe('30');
  });

  it('keeps app-supplied options in step with the root value', async () => {
    const [value, setValue] = createSignal<string | null>('apple');
    const host = document.createElement('div');
    document.body.append(host);
    disposers.push(render(() => (
      <Select items={[{ value: 'apple', label: 'Apple' }, { value: 'pear', label: 'Pear' }]} value={value()} onValueChange={(next) => setValue(next as string | null)}>
        <Select.Native data-testid="native">
          <option value="apple">Apple</option>
          <option value="pear">Pear</option>
        </Select.Native>
      </Select>
    ), host));
    await settle();
    const select = host.querySelector<HTMLSelectElement>('[data-testid="native"]')!;
    expect(select.value).toBe('apple');
    setValue('pear');
    await new Promise((resolve) => setTimeout(resolve, 0));
    // The part may be re-created when the root's props change; read it again.
    expect(host.querySelector<HTMLSelectElement>('[data-testid="native"]')!.value).toBe('pear');
  });

  it('puts app-supplied options added after mount on the selection', async () => {
    const [shown, setShown] = createSignal(false);
    const host = document.createElement('div');
    document.body.append(host);
    disposers.push(render(() => (
      <Select items={[{ value: 'apple', label: 'Apple' }, { value: 'pear', label: 'Pear' }]} defaultValue="pear">
        <Select.Native data-testid="native">
          <Show when={shown()}>
            <option value="apple">Apple</option>
            <option value="pear">Pear</option>
          </Show>
        </Select.Native>
      </Select>
    ), host));
    await settle();
    setShown(true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(host.querySelector<HTMLSelectElement>('[data-testid="native"]')!.value).toBe('pear');
  });

  // Mounts a nullable select with app options and no empty option in a form
  // under `host`, picks Pear, resets the form and returns what it submits.
  async function resetAfterPickingPear(host: HTMLElement, attach?: () => void): Promise<string[]> {
    disposers.push(render(() => (
      <form data-testid="form">
        <Select items={[{ value: 'apple', label: 'Apple' }, { value: 'pear', label: 'Pear' }]} nullable defaultValue={null} name="fruit">
          <Select.Native data-testid="native">
            <option value="apple">Apple</option>
            <option value="pear">Pear</option>
          </Select.Native>
        </Select>
      </form>
    ), host));
    await settle();
    attach?.();
    const form = host.querySelector<HTMLFormElement>('[data-testid="form"]')!;
    const select = host.querySelector<HTMLSelectElement>('[data-testid="native"]')!;
    select.value = 'pear';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    await settle();
    form.reset();
    await new Promise((resolve) => setTimeout(resolve, 0));
    return new FormData(form).getAll('fruit').map(String);
  }

  it('clears app-supplied options without an empty option on form reset', async () => {
    const host = document.createElement('div');
    document.body.append(host);
    expect(await resetAfterPickingPear(host)).toEqual([]);
  });

  it('clears app-supplied options on form reset inside a shadow root', async () => {
    const outer = document.createElement('div');
    document.body.append(outer);
    const host = document.createElement('div');
    outer.attachShadow({ mode: 'open' }).append(host);
    expect(await resetAfterPickingPear(host)).toEqual([]);
  });

  it('clears app-supplied options on form reset after a detached mount is inserted', async () => {
    const fragment = document.createDocumentFragment();
    const host = document.createElement('div');
    fragment.append(host);
    expect(await resetAfterPickingPear(host, () => document.body.append(fragment))).toEqual([]);
  });
});
