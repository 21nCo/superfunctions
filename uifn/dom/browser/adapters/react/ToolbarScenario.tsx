import React from 'react';
import { ToolbarButton, ToolbarRoot } from '@uifn/react/toolbar';
import { installToolbarStyles, TOOLBAR_CONTROLS, toolbarItems, type ToolbarFixtureOptions } from '../toolbar';

export function ToolbarScenario(options: ToolbarFixtureOptions) {
  installToolbarStyles();
  const [count, setCount] = React.useState(0);
  const onActivate = () => setCount((value) => value + 1);
  return (
    <>
      <button type="button">Before toolbar</button>
      <div id="toolbar-panel" hidden>
        <fieldset disabled>
          <ToolbarRoot items={toolbarItems(options)}>
            {TOOLBAR_CONTROLS.map(({ label, ...control }) => {
              const polymorphic = control.disabled && options.polymorphic;
              return (
                <ToolbarButton
                  key={label}
                  {...control}
                  onClick={onActivate}
                  onClickCapture={polymorphic ? onActivate : undefined}
                  onAuxClick={polymorphic ? onActivate : undefined}
                  render={polymorphic ? ({ props }) => <a {...props} href="#unavailable" /> : undefined}
                >
                  {label}
                </ToolbarButton>
              );
            })}
          </ToolbarRoot>
        </fieldset>
      </div>
      <button type="button">After toolbar</button>
      <output aria-label="Activations">{count}</output>
    </>
  );
}
