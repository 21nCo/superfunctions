import { mount, unmount, type Component } from 'svelte';
import type { AdapterScenarioModule } from '../scenario';
import LongPopupsScenario from './LongPopupsScenario.svelte';
import TabsScenario from './TabsScenario.svelte';
import TypeaheadScenario from './TypeaheadScenario.svelte';

const scenarios: Record<string, Component> = { 'long-popups': LongPopupsScenario, tabs: TabsScenario, typeahead: TypeaheadScenario };

export const mountScenario: AdapterScenarioModule['mountScenario'] = (scenario, target) => {
  const component = scenarios[scenario];
  if (!component) throw new Error(`svelte has no "${scenario}" scenario`);
  const instance = mount(component, { target });
  return () => { void unmount(instance); };
};
