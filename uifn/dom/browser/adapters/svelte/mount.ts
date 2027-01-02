import { mount, unmount, type Component } from 'svelte';
import type { AdapterScenarioModule } from '../scenario';
import ComposedItemsValueScenario from './ComposedItemsValueScenario.svelte';
import ComposedMenuScenario from './ComposedMenuScenario.svelte';
import FormControlsScenario from './FormControlsScenario.svelte';
import LongPopupsScenario from './LongPopupsScenario.svelte';
import MenuFilterScenario from './MenuFilterScenario.svelte';
import MenuSelectScenario from './MenuSelectScenario.svelte';
import MenubarControlScenario from './MenubarControlScenario.svelte';
import ScrollAreaScenario from './ScrollAreaScenario.svelte';
import SelectionArrowsScenario from './SelectionArrowsScenario.svelte';
import TabsScenario from './TabsScenario.svelte';
import TextValueScenario from './TextValueScenario.svelte';
import TypeaheadScenario from './TypeaheadScenario.svelte';
import ToolbarScenario from './ToolbarScenario.svelte';
import { TOOLBAR_SCENARIOS } from '../toolbar';
import ComposedChoicesScenario from './ComposedChoicesScenario.svelte';
import ComposedDialogMenuScenario from './ComposedDialogMenuScenario.svelte';
import ComposedTooltipLayerScenario from './ComposedTooltipLayerScenario.svelte';
import ModalBackgroundScenario from './ModalBackgroundScenario.svelte';
import NumericReadoutScenario from './NumericReadoutScenario.svelte';
import { PORTAL_SCENARIOS } from '../portal-containers';
import PortalContainersScenario from './PortalContainersScenario.svelte';

const scenarios: Record<string, Component> = {
  'composed-choices': ComposedChoicesScenario,
  'composed-dialog-menu': ComposedDialogMenuScenario,
  'composed-items-and-value': ComposedItemsValueScenario,
  'composed-menu': ComposedMenuScenario,
  'composed-tooltip-layer': ComposedTooltipLayerScenario,
  'form-controls': FormControlsScenario,
  'long-popups': LongPopupsScenario,
  'modal-background': ModalBackgroundScenario,
  'menu-filter': MenuFilterScenario,
  'menu-select': MenuSelectScenario,
  'menubar-control': MenubarControlScenario,
  'numeric-readout': NumericReadoutScenario,
  'scroll-area': ScrollAreaScenario,
  'selection-arrows': SelectionArrowsScenario,
  tabs: TabsScenario,
  'text-value': TextValueScenario,
  typeahead: TypeaheadScenario,
};

export const mountScenario: AdapterScenarioModule['mountScenario'] = (scenario, target) => {
  const toolbarOptions = TOOLBAR_SCENARIOS[scenario];
  // The polymorphic case renders a button as a link through React's render prop only.
  const instance = toolbarOptions && !toolbarOptions.polymorphic
    ? mount(ToolbarScenario, { target, props: { options: toolbarOptions } })
    : mountComponent(scenario, target);
  return () => { void unmount(instance); };
};

function mountComponent(scenario: string, target: HTMLElement) {
  const portalOptions = PORTAL_SCENARIOS[scenario]?.();
  if (portalOptions) return mount(PortalContainersScenario, { target, props: portalOptions });
  const component = scenarios[scenario];
  if (!component) throw new Error(`svelte has no "${scenario}" scenario`);
  return mount(component, { target });
}
