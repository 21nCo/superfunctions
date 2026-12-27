import * as React from 'react';
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MENUBAR_SELECT_ITEMS,
  MENU_SELECT_ITEMS,
  runMenuSelectCases,
  type MenuSelectPrimitive,
  type MenuSelectView,
} from '../../../parity/src/menu-select-cases';
import { ContextMenu, Menu, Menubar } from '../index';

function View({ primitive, view: { root, onSelect } }: { primitive: MenuSelectPrimitive; view: MenuSelectView }) {
  if (primitive === 'Menubar') {
    return (
      <Menubar.Root {...root} items={MENUBAR_SELECT_ITEMS}>
        <Menubar.Menu value="file">
          <Menubar.Trigger value="file">File</Menubar.Trigger>
          <Menubar.Content value="file">
            <Menubar.Item value="copy" onSelect={onSelect.copy}>Copy</Menubar.Item>
            <Menubar.Item value="paste" onSelect={onSelect.paste}>Paste</Menubar.Item>
            <Menubar.Item value="locked" onSelect={onSelect.locked}>Locked</Menubar.Item>
            <Menubar.SubmenuTrigger value="share">Share</Menubar.SubmenuTrigger>
            <Menubar.SubmenuContent value="share">
              <Menubar.Item value="email" onSelect={onSelect.email}>Email</Menubar.Item>
            </Menubar.SubmenuContent>
          </Menubar.Content>
        </Menubar.Menu>
      </Menubar.Root>
    );
  }
  const Popup = primitive === 'Menu' ? Menu : ContextMenu;
  return (
    <Popup.Root {...root} items={MENU_SELECT_ITEMS}>
      <Popup.Trigger>Actions</Popup.Trigger>
      <Popup.Content>
        <Popup.Item value="copy" onSelect={onSelect.copy}>Copy</Popup.Item>
        <Popup.Item value="paste" onSelect={onSelect.paste}>Paste</Popup.Item>
        <Popup.Item value="locked" onSelect={onSelect.locked}>Locked</Popup.Item>
        <Popup.SubmenuTrigger value="share">Share</Popup.SubmenuTrigger>
        <Popup.SubmenuContent value="share">
          <Popup.Item value="email" onSelect={onSelect.email}>Email</Popup.Item>
        </Popup.SubmenuContent>
      </Popup.Content>
    </Popup.Root>
  );
}

let mounted: { primitive: MenuSelectPrimitive; rerender: (ui: React.ReactElement) => void };
const element = (primitive: MenuSelectPrimitive, view: MenuSelectView) => (
  <React.StrictMode><View primitive={primitive} view={view} /></React.StrictMode>
);

runMenuSelectCases('React', {
  async mount(primitive, view) {
    mounted = { primitive, rerender: render(element(primitive, view)).rerender };
  },
  async update(view) { mounted.rerender(element(mounted.primitive, view)); },
  act: (interaction) => act(async () => interaction()),
  async unmount() { cleanup(); },
}, { afterEach, describe, expect, it, vi });
