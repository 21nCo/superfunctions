import { mount, unmount, type Component } from 'svelte';
import type { AdapterScenarioModule } from '../scenario';
import ComposedMenuScenario from './ComposedMenuScenario.svelte';
import LongPopupsScenario from './LongPopupsScenario.svelte';
import MenuFilterScenario from './MenuFilterScenario.svelte';
import MenubarControlScenario from './MenubarControlScenario.svelte';
import TabsScenario from './TabsScenario.svelte';

const scenarios: Record<string, Component> = {
  'composed-menu': ComposedMenuScenario,
  'long-popups': LongPopupsScenario,
  'menu-filter': MenuFilterScenario,
  'menubar-control': MenubarControlScenario,
  tabs: TabsScenario,
};

export const mountScenario: AdapterScenarioModule['mountScenario'] = (scenario, target) => {
  const component = scenarios[scenario];
  if (!component) throw new Error(`svelte has no "${scenario}" scenario`);
  const instance = mount(component, { target });
  return () => { void unmount(instance); };
};
