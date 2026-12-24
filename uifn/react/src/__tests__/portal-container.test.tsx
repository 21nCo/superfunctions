import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { UIFnEnvironment, UIFnEnvironmentWarning } from '@uifn/core/environment';
import { UIFN_PORTAL_CONTAINER_CAPABILITY, type UIFnPortalTarget } from '@uifn/dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Combobox, Dialog, Menu, Popover, Portal, Select, Tooltip } from '../index';

type Container = UIFnPortalTarget | null;
interface TreeOptions {
  readonly container?: Container;
  readonly environment?: UIFnEnvironment;
}

const items = [{ value: 'alpha', label: 'Alpha' }];
let root: Root;
let host: HTMLElement;
let given: HTMLElement;
let fallback: HTMLElement;

// Each tree gives `container` to the outermost floating part, as an app would.
const trees: Record<string, (options: TreeOptions) => React.ReactElement> = {
  Menu: ({ container, environment }) => (
    <Menu defaultOpen environment={environment}>
      <Menu.Trigger>Open</Menu.Trigger>
      <Menu.Content container={container} data-testid="content"><Menu.Item value="alpha">Alpha</Menu.Item></Menu.Content>
    </Menu>
  ),
  Popover: ({ container, environment }) => (
    <Popover defaultOpen environment={environment}>
      <Popover.Trigger>Open</Popover.Trigger>
      <Popover.Content container={container} aria-label="Popover" data-testid="content">Popover text</Popover.Content>
    </Popover>
  ),
  Tooltip: ({ container, environment }) => (
    <Tooltip defaultOpen environment={environment}>
      <Tooltip.Trigger>Open</Tooltip.Trigger>
      <Tooltip.Content container={container} data-testid="content">Tooltip text</Tooltip.Content>
    </Tooltip>
  ),
  Select: ({ container, environment }) => (
    <Select defaultOpen items={items} environment={environment}>
      <Select.Trigger>Open</Select.Trigger>
      <Select.Content container={container} data-testid="content"><Select.Item value="alpha">Alpha</Select.Item></Select.Content>
    </Select>
  ),
  Dialog: ({ container, environment }) => (
    <Dialog defaultOpen environment={environment}>
      <Dialog.Trigger>Open</Dialog.Trigger>
      <Dialog.Portal container={container} data-testid="content">
        <Dialog.Content aria-label="Dialog">Dialog text</Dialog.Content>
      </Dialog.Portal>
    </Dialog>
  ),
};
const primitives = Object.keys(trees);
const containerForms: ReadonlyArray<[string, (element: HTMLElement) => UIFnPortalTarget]> = [
  ['an element', (element) => element],
  ['a selector', (element) => `#${element.id}`],
  ['a function', (element) => () => element],
];
const cases = primitives.flatMap((name) => containerForms.map(([form, toTarget]) => ({ name, form, toTarget })));

function appendElement(id: string): HTMLElement {
  const element = document.createElement('div');
  element.id = id;
  document.body.append(element);
  return element;
}

function environmentWith(target: UIFnPortalTarget, warnings: UIFnEnvironmentWarning[] = []): UIFnEnvironment {
  return {
    mode: 'development',
    warn: (warning) => warnings.push(warning),
    capabilities: { [UIFN_PORTAL_CONTAINER_CAPABILITY]: target },
  };
}

const render = (tree: React.ReactElement) => act(async () => root.render(tree));
const content = () => document.querySelector<HTMLElement>('[data-testid="content"]');

beforeEach(() => {
  given = appendElement('given-container');
  fallback = appendElement('default-container');
  host = appendElement('host');
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
});

// jsdom does not inherit CSS variables; uifn/dom/browser/adapters/portal-containers.spec.ts checks them.
describe('React portal containers', () => {
  it.each(cases)('$name mounts in a container given as $form, ahead of the environment default', async ({ name, toTarget }) => {
    await render(trees[name]({ container: toTarget(given), environment: environmentWith(fallback) }));
    expect(content()?.parentElement).toBe(given);
  });

  it.each(cases)('$name mounts in an environment default given as $form', async ({ name, toTarget }) => {
    await render(trees[name]({ environment: environmentWith(toTarget(fallback)) }));
    expect(content()?.parentElement).toBe(fallback);
  });

  it.each(primitives)('%s mounts in the body with neither, and moves when it gets a container', async (name) => {
    await render(trees[name]({}));
    expect(content()?.parentElement).toBe(document.body);
    await render(trees[name]({ container: given }));
    expect(content()?.parentElement).toBe(given);
    await render(trees[name]({ container: '#default-container' }));
    expect(content()?.parentElement).toBe(fallback);
  });

  it.each(primitives)('%s falls back to the environment default with one warning when a selector matches nothing', async (name) => {
    const warnings: UIFnEnvironmentWarning[] = [];
    const environment = environmentWith(fallback, warnings);
    await render(trees[name]({ container: '#missing', environment }));
    await render(trees[name]({ container: '#missing', environment }));
    expect(content()?.parentElement).toBe(fallback);
    expect(warnings.map(({ code }) => code)).toEqual(['UIFN_PORTAL_CONTAINER_NOT_FOUND']);
  });

  it.each(primitives)('%s keeps its popup mounted when an inline container function changes identity', async (name) => {
    await render(trees[name]({ container: () => given }));
    const mounted = content();
    const moves = vi.spyOn(given, 'appendChild');
    await render(trees[name]({ container: () => given }));
    expect(content()).toBe(mounted);
    expect(moves).not.toHaveBeenCalled();
  });

  it.each(primitives)('%s reaches a container through a ref set in the same render', async (name) => {
    function App() {
      const ref = React.useRef<HTMLDivElement>(null);
      return <>{trees[name]({ container: () => ref.current })}<div ref={ref} data-testid="late" /></>;
    }
    await render(<React.StrictMode><App /></React.StrictMode>);
    expect(content()?.parentElement).toBe(document.querySelector('[data-testid="late"]'));
  });

  it('passes a container to a Dialog without a Portal part', async () => {
    await render(
      <Dialog defaultOpen>
        <Dialog.Positioner container={given} data-testid="content"><Dialog.Content aria-label="Dialog">Text</Dialog.Content></Dialog.Positioner>
      </Dialog>,
    );
    expect(content()?.parentElement).toBe(given);
  });

  it('moves an input-only Combobox popup only when it has a container', async () => {
    const tree = (container?: Container) => (
      <Combobox defaultOpen items={items} environment={environmentWith(fallback)}>
        <Combobox.Input />
        <Combobox.Content container={container} data-testid="content"><Combobox.Item value="alpha">Alpha</Combobox.Item></Combobox.Content>
      </Combobox>
    );
    await render(tree());
    expect(host.contains(content())).toBe(true);
    await render(tree(given));
    expect(content()?.parentElement).toBe(given);
  });

  it('calls a container function once per mount, and follows a container that is replaced', async () => {
    const create = vi.fn(() => appendElement('created-container'));
    await render(<Portal container={create}><p data-testid="content">Text</p></Portal>);
    await render(<Portal container={create}><p data-testid="content">Text</p></Portal>);
    expect(create).toHaveBeenCalledTimes(1);

    const tree = (key: string) => <><Portal container="#replaced"><p data-testid="content">Text</p></Portal><div key={key} id="replaced" /></>;
    await render(tree('first'));
    await render(tree('second'));
    expect(content()?.parentElement).toBe(document.querySelector('#replaced'));
  });
});
