import React from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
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

const scenarios: Record<string, React.ComponentType> = {
  'long-popups': LongPopupsScenario,
  'modal-background': ModalBackgroundScenario,
  'menu-select': MenuSelectScenario,
  'scroll-area': ScrollAreaScenario,
  'selection-arrows': SelectionArrowsScenario,
  tabs: TabsScenario,
  typeahead: TypeaheadScenario,
  ...Object.fromEntries(Object.entries(TOOLBAR_SCENARIOS).map(([name, options]) => [name, () => <ToolbarScenario {...options} />])),
};

export const mountScenario: AdapterScenarioModule['mountScenario'] = (scenario, target) => {
  const portalOptions = PORTAL_SCENARIOS[scenario]?.();
  const Scenario = portalOptions ? () => <PortalContainersScenario {...portalOptions} /> : scenarios[scenario];
  if (!Scenario) throw new Error(`react has no "${scenario}" scenario`);
  const root = createRoot(target);
  flushSync(() => root.render(<React.StrictMode><Scenario /></React.StrictMode>));
  return () => root.unmount();
};
