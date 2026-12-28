import { createSignal, type Component, type Setter } from 'solid-js';
import { Dynamic, render } from 'solid-js/web';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MENUBAR_SELECT_ITEMS,
  MENU_SELECT_ITEMS,
  runMenuSelectCases,
  type MenuSelectPrimitive,
  type MenuSelectView,
} from '../../../parity/src/menu-select-cases';
import { ContextMenu, Menu, Menubar } from '../index.js';

function MenubarView(props: { view: MenuSelectView }) {
  return (
    <Menubar.Root {...props.view.root} items={MENUBAR_SELECT_ITEMS}>
      <Menubar.Menu value="file">
        <Menubar.Trigger value="file">File</Menubar.Trigger>
        <Menubar.Content value="file">
          <Menubar.Item value="copy" onSelect={props.view.onSelect.copy}>Copy</Menubar.Item>
          <Menubar.Item value="paste" onSelect={props.view.onSelect.paste}>Paste</Menubar.Item>
          <Menubar.Item value="locked" onSelect={props.view.onSelect.locked}>Locked</Menubar.Item>
          <Menubar.SubmenuTrigger value="share">Share</Menubar.SubmenuTrigger>
          <Menubar.SubmenuContent value="share">
            <Menubar.Item value="email" onSelect={props.view.onSelect.email}>Email</Menubar.Item>
          </Menubar.SubmenuContent>
        </Menubar.Content>
      </Menubar.Menu>
    </Menubar.Root>
  );
}

const popupView = (Popup: typeof Menu | typeof ContextMenu) => (props: { view: MenuSelectView }) => (
  <Popup.Root {...props.view.root} items={MENU_SELECT_ITEMS}>
    <Popup.Trigger>Actions</Popup.Trigger>
    <Popup.Content>
      <Popup.Item value="copy" onSelect={props.view.onSelect.copy}>Copy</Popup.Item>
      <Popup.Item value="paste" onSelect={props.view.onSelect.paste}>Paste</Popup.Item>
      <Popup.Item value="locked" onSelect={props.view.onSelect.locked}>Locked</Popup.Item>
      <Popup.SubmenuTrigger value="share">Share</Popup.SubmenuTrigger>
      <Popup.SubmenuContent value="share">
        <Popup.Item value="email" onSelect={props.view.onSelect.email}>Email</Popup.Item>
      </Popup.SubmenuContent>
    </Popup.Content>
  </Popup.Root>
);

const VIEWS: Record<MenuSelectPrimitive, Component<{ view: MenuSelectView }>> = {
  Menu: popupView(Menu),
  ContextMenu: popupView(ContextMenu),
  Menubar: MenubarView,
};

const settle = () => new Promise<void>((resolve) => { setTimeout(resolve); });
let setView: Setter<MenuSelectView>;
let dispose: () => void;

runMenuSelectCases('Solid', {
  async mount(primitive, initial) {
    const host = document.createElement('div');
    document.body.append(host);
    const [view, set] = createSignal(initial);
    setView = set;
    dispose = render(() => <Dynamic component={VIEWS[primitive]} view={view()} />, host);
    await settle();
  },
  async update(view) {
    setView(view);
    await settle();
  },
  async act(interaction) {
    interaction();
    await settle();
  },
  async unmount() {
    dispose();
    document.body.replaceChildren();
  },
}, { afterEach, describe, expect, it, vi });
