import { createSignal, For } from 'solid-js';
import { ToolbarButton, ToolbarRoot } from '@uifn/solid/toolbar';
import { installToolbarStyles, TOOLBAR_CONTROLS, toolbarItems, type ToolbarFixtureOptions } from '../toolbar';

export function ToolbarScenario(options: ToolbarFixtureOptions) {
  installToolbarStyles();
  const [count, setCount] = createSignal(0);
  const onActivate = () => setCount((value) => value + 1);
  return (
    <>
      <button type="button">Before toolbar</button>
      <div id="toolbar-panel" hidden>
        <fieldset disabled>
          <ToolbarRoot items={toolbarItems(options)}>
            <For each={TOOLBAR_CONTROLS}>
              {({ label, ...control }) => <ToolbarButton {...control} onClick={onActivate}>{label}</ToolbarButton>}
            </For>
          </ToolbarRoot>
        </fieldset>
      </div>
      <button type="button">After toolbar</button>
      <output aria-label="Activations">{count()}</output>
    </>
  );
}
