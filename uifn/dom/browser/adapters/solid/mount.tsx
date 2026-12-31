import type { Component } from 'solid-js';
import { render } from 'solid-js/web';
import type { AdapterScenarioModule } from '../scenario';
import { LongPopupsScenario } from './LongPopupsScenario';
import { MenuSelectScenario } from './MenuSelectScenario';
import { ScrollAreaScenario } from './ScrollAreaScenario';
import { SelectionArrowsScenario } from './SelectionArrowsScenario';
import { TabsScenario } from './TabsScenario';
import { TypeaheadScenario } from './TypeaheadScenario';
import { ToolbarScenario } from './ToolbarScenario';
import { TOOLBAR_SCENARIOS } from '../toolbar';
import { ModalBackgroundScenario } from './ModalBackgroundScenario';
import { PORTAL_SCENARIOS } from '../portal-containers';
import { PortalContainersScenario } from './PortalContainersScenario';

// The polymorphic case renders a button as a link through React's render prop only.
const toolbarScenarios = Object.entries(TOOLBAR_SCENARIOS).filter(([, options]) => !options.polymorphic);
const scenarios: Record<string, Component> = {
  'long-popups': LongPopupsScenario,
  'modal-background': ModalBackgroundScenario,
  'menu-select': MenuSelectScenario,
  'scroll-area': ScrollAreaScenario,
  'selection-arrows': SelectionArrowsScenario,
  tabs: TabsScenario,
  typeahead: TypeaheadScenario,
  ...Object.fromEntries(toolbarScenarios.map(([name, options]) => [name, () => <ToolbarScenario {...options} />])),
};

export const mountScenario: AdapterScenarioModule['mountScenario'] = (scenario, target) => {
  const portalOptions = PORTAL_SCENARIOS[scenario]?.();
  const Scenario = portalOptions ? () => <PortalContainersScenario {...portalOptions} /> : scenarios[scenario];
  if (!Scenario) throw new Error(`solid has no "${scenario}" scenario`);
  return render(() => <Scenario />, target);
};
