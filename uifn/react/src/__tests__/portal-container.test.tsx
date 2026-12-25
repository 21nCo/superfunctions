import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { UIFnEnvironment, UIFnEnvironmentWarning } from '@uifn/core/environment';
import { acquireUIFnDomPlatform, UIFN_PORTAL_CONTAINER_CAPABILITY, type UIFnPortalTarget } from '@uifn/dom';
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
        <Dialog.Content aria-label="Dialog">Dialog text <Dialog.Close>Close</Dialog.Close></Dialog.Content>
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

  it('keeps a modal Dialog usable when the environment default is a shadow root', async () => {
    const shadow = given.attachShadow({ mode: 'open' });
    await render(trees.Dialog({ environment: environmentWith(shadow) }));
    expect(given.getAttribute('aria-hidden')).toBeNull();
    expect(fallback.getAttribute('aria-hidden')).toBe('true');
    await act(async () => shadow.querySelector<HTMLElement>('[role="dialog"] button')!.click());
    expect(fallback.getAttribute('aria-hidden')).toBeNull();
  });

  it.each<[string, (environment: UIFnEnvironment) => React.ReactElement]>([
    ['a Portal part', (environment) => trees.Dialog({ environment })],
    ['only a Positioner', (environment) => (
      <Dialog defaultOpen environment={environment}>
        <Dialog.Positioner><Dialog.Content aria-label="Dialog"><Dialog.Close>Close</Dialog.Close></Dialog.Content></Dialog.Positioner>
      </Dialog>
    )],
  ])('isolates the app around the nested container of a modal Dialog with %s', async (_composition, tree) => {
    const main = given.appendChild(document.createElement('main'));
    const container = given.appendChild(document.createElement('div'));
    await render(tree(environmentWith(container)));
    expect([given, container, main].map((element) => element.getAttribute('aria-hidden'))).toEqual([null, null, 'true']);
    await act(async () => container.querySelector<HTMLElement>('[role="dialog"] button')!.click());
    expect(main.getAttribute('aria-hidden')).toBeNull();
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

  describe.each([['only an Input', false], ['a Trigger', true]])('Combobox with %s', (_composition, withTrigger) => {
    const tree = ({ container, environment }: TreeOptions, showContent = true) => (
      <Combobox defaultOpen items={items} environment={environment}>
        <Combobox.Input />
        {withTrigger && <Combobox.Trigger>Open</Combobox.Trigger>}
        {showContent && <Combobox.Content container={container} data-testid="content"><Combobox.Item value="alpha">Alpha</Combobox.Item></Combobox.Content>}
      </Combobox>
    );
    const pickOption = async () => {
      await act(async () => content()!.querySelector<HTMLElement>('[role="option"]')!.click());
      expect(host.querySelector('input')!.value).toBe('Alpha');
    };

    it.each(containerForms)('selects a clicked option in a container outside the React root given as %s', async (_form, toTarget) => {
      await render(tree({ container: toTarget(given) }));
      expect(content()?.parentElement).toBe(given);
      await pickOption();
    });

    it('selects a clicked option after its container changes', async () => {
      await render(tree({}));
      await render(tree({ container: given }));
      expect(content()?.parentElement).toBe(given);
      await render(tree({ container: fallback }));
      expect(content()?.parentElement).toBe(fallback);
      await pickOption();
      await render(tree({}));
      expect(document.querySelectorAll('[data-testid="content"]')).toHaveLength(1);
      expect(fallback.childElementCount).toBe(0);
    });

    it('unmounts only its content cleanly', async () => {
      await render(<React.StrictMode>{tree({ container: given })}</React.StrictMode>);
      await render(<React.StrictMode>{tree({ container: given }, false)}</React.StrictMode>);
      expect(content()).toBeNull();
      expect(given.childElementCount).toBe(0);
    });

    if (withTrigger) {
      it('selects a clicked option in the environment default', async () => {
        await render(<React.StrictMode>{tree({ environment: environmentWith(fallback) })}</React.StrictMode>);
        expect(content()?.parentElement).toBe(fallback);
        await pickOption();
      });
    }
  });

  it('delivers React events from a Popover in a container outside the React root', async () => {
    const onClick = vi.fn();
    await render(
      <Popover defaultOpen>
        <Popover.Trigger>Open</Popover.Trigger>
        <Popover.Positioner container={given} data-testid="content">
          <Popover.Content aria-label="Popover"><button onClick={onClick}>Act</button></Popover.Content>
        </Popover.Positioner>
      </Popover>,
    );
    expect(content()?.parentElement).toBe(given);
    await act(async () => content()!.querySelector('button')!.click());
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it('refuses a container on Content nested in a Positioner', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await expect(render(
      <Popover defaultOpen>
        <Popover.Trigger>Open</Popover.Trigger>
        <Popover.Positioner><Popover.Content container={given} aria-label="Popover">Text</Popover.Content></Popover.Positioner>
      </Popover>,
    )).rejects.toThrow('Pass container to Positioner');
    error.mockRestore();
  });

  it('follows an environment default that arrives or changes after the Portal mounts', async () => {
    const tree = (environment?: UIFnEnvironment) => <Portal environment={environment}><p data-testid="content">Text</p></Portal>;
    await render(tree());
    expect(content()?.parentElement).toBe(document.body);
    await render(tree(environmentWith(fallback)));
    expect(content()?.parentElement).toBe(fallback);
    await render(tree(environmentWith('#given-container')));
    expect(content()?.parentElement).toBe(given);
    await render(tree());
    expect(content()?.parentElement).toBe(document.body);
  });

  it('follows an environment default that changes from one function to another', async () => {
    const toGiven = vi.fn(() => given);
    const toFallback = vi.fn(() => fallback);
    const tree = (target: UIFnPortalTarget) => <Portal environment={environmentWith(target)}><p data-testid="content">Text</p></Portal>;
    await render(tree(toGiven));
    await render(tree(toGiven));
    expect(content()?.parentElement).toBe(given);
    expect(toGiven).toHaveBeenCalledTimes(1);
    await render(tree(toFallback));
    expect(content()?.parentElement).toBe(fallback);
    expect(toFallback).toHaveBeenCalledTimes(1);
  });

  it.each(primitives)('%s falls back to the default of the shared document scope when a selector matches nothing', async (name) => {
    const warnings: UIFnEnvironmentWarning[] = [];
    const lease = acquireUIFnDomPlatform({ root: document, environment: { scopeId: 'shared', ...environmentWith(fallback, warnings) } });
    try {
      await render(trees[name]({ container: '#missing' }));
      expect(content()?.parentElement).toBe(fallback);
      expect(warnings.map(({ code }) => code)).toEqual(['UIFN_PORTAL_CONTAINER_NOT_FOUND']);
      await act(async () => root.render(null));
    } finally {
      lease.release();
    }
  });

  it('calls a function that returns a detached container once, and keeps that container when the app attaches it', async () => {
    const create = vi.fn(() => document.createElement('div'));
    const tree = () => <React.StrictMode><Portal container={() => create()}><p data-testid="content">Text</p></Portal></React.StrictMode>;
    await render(tree());
    await render(tree());
    expect(create).toHaveBeenCalledTimes(1);
    const created = create.mock.results[0]!.value as HTMLElement;
    document.body.append(created);
    await render(tree());
    expect(content()?.parentElement).toBe(created);
    expect(create).toHaveBeenCalledTimes(1);

    created.remove();
    await render(tree());
    expect(create).toHaveBeenCalledTimes(2);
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
