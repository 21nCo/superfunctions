import type { JSX } from 'solid-js';
import { render } from 'solid-js/web';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Switch } from '../index.js';

const disposers: Array<() => void> = [];

afterEach(() => {
  disposers.splice(0).forEach((dispose) => dispose());
  document.body.replaceChildren();
});

function mount(tree: () => JSX.Element) {
  const host = document.createElement('div');
  document.body.append(host);
  disposers.push(render(tree, host));
  return {
    control: host.querySelector('[role="switch"]')!,
    label: host.querySelector<HTMLElement>('[data-testid="label"]')!,
  };
}

// UIF-300 names the control by its label here; until then the generated reference stays out.
describe('Solid Switch beside a rendered Switch.Label', () => {
  it.each<[Parameters<typeof Switch.Control>[0], string | null, string | null]>([
    [{}, null, null],
    [{ 'aria-label': 'Email alerts' }, 'Email alerts', null],
    [{ 'aria-labelledby': 'app-heading' }, null, 'app-heading'],
  ])('gives the control only the name attributes the app writes (%j)', (controlProps, name, labelledby) => {
    const { control, label } = mount(() => (
      <Switch.Root>
        <Switch.HiddenInput />
        <Switch.Control {...controlProps} />
        <Switch.Label data-testid="label">Notify me</Switch.Label>
      </Switch.Root>
    ));
    expect(control.getAttribute('aria-label')).toBe(name);
    expect(control.getAttribute('aria-labelledby')).toBe(labelledby);
    expect(label.getAttribute('for')).toBe(control.id);
  });

  it.each([
    ['as', () => <Switch.Label as="label" data-testid="label">Notify me</Switch.Label>],
    ['a render callback', () => <Switch.Label render={(api) => <label {...api.props()} data-testid="label">Notify me</label>} />],
  ])('toggles once from a native label composed through %s', async (_composition, nativeLabel) => {
    const onCheckedChange = vi.fn();
    const { control, label } = mount(() => (
      <Switch.Root as="div" onCheckedChange={onCheckedChange}>
        <Switch.HiddenInput />
        <Switch.Control />
        {nativeLabel()}
      </Switch.Root>
    ));
    label.click();
    await Promise.resolve();
    expect(control.getAttribute('aria-checked')).toBe('true');
    expect(onCheckedChange).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])('submits what a read-only switch shows after a click on its label (on: %s)', async (on) => {
    const { control, label } = mount(() => (
      <form>
        <Switch.Root name="alerts" readOnly defaultChecked={on}>
          <Switch.HiddenInput />
          <Switch.Control />
          <Switch.Label data-testid="label">Notify me</Switch.Label>
        </Switch.Root>
      </form>
    ));
    label.click();
    await Promise.resolve();
    expect(control.getAttribute('aria-checked')).toBe(String(on));
    expect([...new FormData(document.querySelector('form')!)]).toEqual(on ? [['alerts', 'on']] : []);
  });
});
