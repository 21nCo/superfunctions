import React from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import type { AdapterScenarioModule } from '../scenario';
import { LongPopupsScenario } from './LongPopupsScenario';
import { ScrollAreaScenario } from './ScrollAreaScenario';
import { SelectionArrowsScenario } from './SelectionArrowsScenario';
import { TabsScenario } from './TabsScenario';
import { TypeaheadScenario } from './TypeaheadScenario';
import { ToolbarScenario } from './ToolbarScenario';
import { TOOLBAR_SCENARIOS } from '../toolbar';

const scenarios: Record<string, React.ComponentType> = {
  'long-popups': LongPopupsScenario,
  'scroll-area': ScrollAreaScenario,
  'selection-arrows': SelectionArrowsScenario,
  tabs: TabsScenario,
  typeahead: TypeaheadScenario,
  ...Object.fromEntries(Object.entries(TOOLBAR_SCENARIOS).map(([name, options]) => [name, () => <ToolbarScenario {...options} />])),
};

export const mountScenario: AdapterScenarioModule['mountScenario'] = (scenario, target) => {
  const Scenario = scenarios[scenario];
  if (!Scenario) throw new Error(`react has no "${scenario}" scenario`);
  const root = createRoot(target);
  flushSync(() => root.render(<React.StrictMode><Scenario /></React.StrictMode>));
  return () => root.unmount();
};
