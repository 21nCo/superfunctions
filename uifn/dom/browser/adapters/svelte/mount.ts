import { mount, unmount, type Component } from 'svelte';
import type { AdapterScenarioModule } from '../scenario';
import FormControlsScenario from './FormControlsScenario.svelte';
import LongPopupsScenario from './LongPopupsScenario.svelte';
import TabsScenario from './TabsScenario.svelte';
import TypeaheadScenario from './TypeaheadScenario.svelte';
import ToolbarScenario from './ToolbarScenario.svelte';
import { TOOLBAR_SCENARIOS } from '../toolbar';

const scenarios: Record<string, Component> = { 'form-controls': FormControlsScenario, 'long-popups': LongPopupsScenario, tabs: TabsScenario, typeahead: TypeaheadScenario };

export const mountScenario: AdapterScenarioModule['mountScenario'] = (scenario, target) => {
  const toolbarOptions = TOOLBAR_SCENARIOS[scenario];
  // The polymorphic case renders a button as a link through React's render prop only.
  const instance = toolbarOptions && !toolbarOptions.polymorphic
    ? mount(ToolbarScenario, { target, props: { options: toolbarOptions } })
    : mountComponent(scenario, target);
  return () => { void unmount(instance); };
};

function mountComponent(scenario: string, target: HTMLElement) {
  const component = scenarios[scenario];
  if (!component) throw new Error(`svelte has no "${scenario}" scenario`);
  return mount(component, { target });
}
