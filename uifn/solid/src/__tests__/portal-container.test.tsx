import { createSignal, type JSX } from 'solid-js';
import { render } from 'solid-js/web';
import { UIFN_PORTAL_CONTAINER_CAPABILITY, type UIFnPortalTarget } from '@uifn/dom';
import type { UIFnEnvironment } from '@uifn/core/environment';
import { afterEach, describe, expect, it } from 'vitest';
import { Dialog, Menu, Popover, Select, Tooltip } from '../index.js';

interface TreeProps {
  readonly container?: UIFnPortalTarget;
  readonly environment: UIFnEnvironment;
}

const trees: Record<string, (props: TreeProps) => JSX.Element> = {
  Menu: (props) => (
    <Menu.Root defaultOpen environment={props.environment}>
      <Menu.Trigger>Open</Menu.Trigger>
      <Menu.Content container={props.container} data-testid="portaled"><Menu.Item value="alpha">Alpha</Menu.Item></Menu.Content>
    </Menu.Root>
  ),
  Popover: (props) => (
    <Popover.Root defaultOpen environment={props.environment}>
      <Popover.Trigger>Open</Popover.Trigger>
      <Popover.Content container={props.container} aria-label="Popover" data-testid="portaled">Popover text</Popover.Content>
    </Popover.Root>
  ),
  Tooltip: (props) => (
    <Tooltip.Root defaultOpen environment={props.environment}>
      <Tooltip.Trigger>Open</Tooltip.Trigger>
      <Tooltip.Content container={props.container} data-testid="portaled">Tooltip text</Tooltip.Content>
    </Tooltip.Root>
  ),
  Select: (props) => (
    <Select.Root defaultOpen items={[{ value: 'alpha', label: 'Alpha' }]} environment={props.environment}>
      <Select.Trigger>Open</Select.Trigger>
      <Select.Positioner container={props.container} data-testid="portaled">
        <Select.Content><Select.Item value="alpha">Alpha</Select.Item></Select.Content>
      </Select.Positioner>
    </Select.Root>
  ),
  Dialog: (props) => (
    <Dialog.Root defaultOpen environment={props.environment}>
      <Dialog.Trigger>Open</Dialog.Trigger>
      <Dialog.Portal container={props.container} data-testid="portaled">
        <Dialog.Content aria-label="Dialog">Dialog text <Dialog.Close>Close</Dialog.Close></Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  ),
};

let dispose: (() => void) | undefined;

async function settle(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

afterEach(() => {
  dispose?.();
  document.body.replaceChildren();
});

describe('Solid portal containers', () => {
  it('keeps a modal Dialog usable when the environment default is a shadow root', async () => {
    const [app, background, host] = ['app', 'background', 'host'].map(() => document.body.appendChild(document.createElement('div')));
    const shadow = app.attachShadow({ mode: 'open' });
    const environment = { capabilities: { [UIFN_PORTAL_CONTAINER_CAPABILITY]: shadow } };
    dispose = render(() => trees.Dialog({ environment }), host);
    await settle();
    expect(app.getAttribute('aria-hidden')).toBeNull();
    expect(background.getAttribute('aria-hidden')).toBe('true');
    shadow.querySelector<HTMLElement>('[role="dialog"] button')!.click();
    await settle();
    expect(background.getAttribute('aria-hidden')).toBeNull();
  });

  it('isolates the app around the nested container of a modal Dialog', async () => {
    const app = document.body.appendChild(document.createElement('div'));
    const [main, container, host] = ['main', 'div', 'div'].map((name) => app.appendChild(document.createElement(name)));
    const environment = { capabilities: { [UIFN_PORTAL_CONTAINER_CAPABILITY]: container } };
    dispose = render(() => trees.Dialog({ environment }), host);
    await settle();
    expect([app, container, main].map((element) => element.getAttribute('aria-hidden'))).toEqual([null, null, 'true']);
    container.querySelector<HTMLElement>('[role="dialog"] button')!.click();
    await settle();
    expect(main.getAttribute('aria-hidden')).toBeNull();
  });

  it.each(Object.keys(trees))('%s mounts in its container, else in the environment default', async (name) => {
    const given = document.createElement('div');
    given.id = 'given-container';
    const fallback = document.createElement('div');
    const host = document.createElement('div');
    document.body.append(given, fallback, host);
    const environment = { capabilities: { [UIFN_PORTAL_CONTAINER_CAPABILITY]: fallback } };
    const [container, setContainer] = createSignal<UIFnPortalTarget | undefined>();
    const Tree = trees[name];
    dispose = render(() => <Tree container={container()} environment={environment} />, host);
    await settle();
    const portaled = document.querySelector('[data-testid="portaled"]');
    expect(portaled?.parentElement).toBe(fallback);
    const forms: UIFnPortalTarget[] = [given, '#given-container', () => given];
    for (const form of forms) {
      setContainer(() => form);
      await settle();
      expect(portaled?.parentElement).toBe(given);
      setContainer(undefined);
      await settle();
      expect(portaled?.parentElement).toBe(fallback);
    }
  });
});
