import { render } from 'solid-js/web';
import { afterEach, describe, expect, it } from 'vitest';
import { Toast } from '../index.js';

const disposers: Array<() => void> = [];

function mount(component: () => unknown): HTMLElement {
  const host = document.createElement('div');
  document.body.append(host);
  disposers.push(render(component as never, host));
  return host;
}

afterEach(() => {
  disposers.splice(0).forEach((dispose) => dispose());
  document.body.replaceChildren();
});

const toasts = [{ id: 'a', title: 'Saved', duration: null }];

describe('Solid Toast.Action and Toast.Close', () => {
  it('render plain buttons with type="button" and no role', () => {
    const host = mount(() => (
      <Toast toasts={toasts}>
        <Toast.Root value="a">
          <Toast.Action value="a">Undo</Toast.Action>
          <Toast.Close value="a">Close</Toast.Close>
        </Toast.Root>
      </Toast>
    ));
    for (const button of host.querySelectorAll('button')) {
      expect(button.getAttribute('type')).toBe('button');
      expect(button.hasAttribute('role')).toBe(false);
    }
    expect(host.querySelectorAll('button')).toHaveLength(2);
  });

  it('give an element without a type attribute the button role instead', () => {
    const host = mount(() => (
      <Toast toasts={toasts}>
        <Toast.Root value="a">
          <Toast.Action value="a" as="span" tabIndex={0}>Undo</Toast.Action>
        </Toast.Root>
      </Toast>
    ));
    const action = host.querySelector('span[data-toast-id="a"]');
    expect(action?.getAttribute('role')).toBe('button');
    expect(action?.getAttribute('tabindex')).toBe('0');
    expect(action?.hasAttribute('type')).toBe(false);
  });

  it('keep the button type when a render callback chooses a native button', () => {
    let submits = 0;
    const host = mount(() => (
      <form onSubmit={(event) => { event.preventDefault(); submits += 1; }}>
        <Toast toasts={toasts}>
          <Toast.Root value="a">
            <Toast.Action value="a" as="span" render={(payload) => <button {...payload.props()}>Undo</button>} />
          </Toast.Root>
        </Toast>
      </form>
    ));
    const action = host.querySelector<HTMLButtonElement>('button[data-toast-id="a"]');
    expect(action?.getAttribute('type')).toBe('button');
    expect(action?.hasAttribute('role')).toBe(false);
    action?.click();
    expect(submits).toBe(0);
  });

  it('keep the button type on a custom element, which may forward it', () => {
    const host = mount(() => (
      <Toast toasts={toasts}>
        <Toast.Root value="a">
          <Toast.Action value="a" as={'form-action' as never}>Undo</Toast.Action>
        </Toast.Root>
      </Toast>
    ));
    const action = host.querySelector('form-action');
    expect(action?.getAttribute('type')).toBe('button');
    expect(action?.hasAttribute('role')).toBe(false);
  });

  it('keep the button type on a customized built-in', () => {
    const host = mount(() => (
      <Toast toasts={toasts}>
        <Toast.Root value="a">
          <Toast.Action value="a" as="div" {...{ is: 'form-action' }}>Undo</Toast.Action>
        </Toast.Root>
      </Toast>
    ));
    const action = host.querySelector('div[data-toast-id="a"]');
    expect(action?.getAttribute('type')).toBe('button');
    expect(action?.hasAttribute('role')).toBe(false);
  });

  it('leave native roles alone on other elements', () => {
    const host = mount(() => (
      <Toast toasts={toasts}>
        <Toast.Root value="a">
          <Toast.Action value="a" as="select" />
        </Toast.Root>
      </Toast>
    ));
    const action = host.querySelector('select');
    expect(action?.hasAttribute('role')).toBe(false);
    expect(action?.hasAttribute('type')).toBe(false);
  });
});
