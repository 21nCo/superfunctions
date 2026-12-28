import { flushSync, mount, unmount } from 'svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runMenuSelectCases, type MenuSelectView } from '../../parity/src/menu-select-cases';
import MenuSelectHarness from './fixtures/MenuSelectHarness.svelte';

let mounted: { update(view: MenuSelectView): void };

async function settle(): Promise<void> {
  flushSync();
  await new Promise<void>((resolve) => { setTimeout(resolve); });
}

runMenuSelectCases('Svelte', {
  async mount(primitive, initial) {
    mounted = mount(MenuSelectHarness, { target: document.body, props: { primitive, initial } });
    await settle();
  },
  async update(view) {
    mounted.update(view);
    await settle();
  },
  async act(interaction) {
    interaction();
    await settle();
  },
  async unmount() {
    await unmount(mounted);
    document.body.replaceChildren();
  },
}, { afterEach, describe, expect, it, vi });
