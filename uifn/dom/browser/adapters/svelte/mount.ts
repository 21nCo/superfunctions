import { mount, unmount, type Component } from 'svelte';
import type { AdapterScenarioModule } from '../scenario';
import LongPopupsScenario from './LongPopupsScenario.svelte';
import StringStyleScenario from './StringStyleScenario.svelte';
import TabsScenario from './TabsScenario.svelte';

const scenarios: Record<string, Component> = {
  'long-popups': LongPopupsScenario, 'string-style': StringStyleScenario, tabs: TabsScenario,
};

export const mountScenario: AdapterScenarioModule['mountScenario'] = (scenario, target) => {
  const component = scenarios[scenario];
  if (!component) throw new Error(`svelte has no "${scenario}" scenario`);
  const instance = mount(component, { target });
  return () => { void unmount(instance); };
};
