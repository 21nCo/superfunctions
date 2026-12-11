import * as React from 'react';
import {
  observeUIFnNativeSelectOptions,
  syncUIFnNativeSelectOptions,
  type UIFnSelectOptionContent,
} from '@uifn/core/parts';
import type { ReactPrimitivePartBehavior, ReactPrimitivePartBehaviorContext } from './compound';

function renderOption(entry: UIFnSelectOptionContent): React.ReactNode {
  // React selects options through the select's value, not `selected`.
  return (
    <option key={`option:${entry.key ?? ''}`} value={entry.value} data-uifn-key={entry.key} disabled={entry.disabled}>{entry.label}</option>
  );
}

function useNativeSelect({ bridge, part, props, defaultContent }: ReactPrimitivePartBehaviorContext): React.ReactNode {
  // A native select is uncontrolled in React: the server markup starts on the
  // selection, and after each render the options are put on it by item key.
  if (props.value === undefined && props.defaultValue === undefined) {
    const state = bridge.getSnapshot().state;
    const selectedKeys = new Set(state.selectedKeys as readonly string[] | undefined);
    const items = (state.items ?? []) as ReadonlyArray<{ id: string; serializedValue: string }>;
    const selected = items.filter((item) => selectedKeys.has(item.id)).map((item) => item.serializedValue);
    props.defaultValue = props.multiple ? selected : selected[0] ?? '';
  }
  React.useEffect(() => {
    syncUIFnNativeSelectOptions(bridge.getElement(part), bridge.getSnapshot().state);
  });
  // Options that change outside this render (a child's own state, a form
  // reset) follow the selection too.
  const optionObserver = React.useRef<{ element: unknown; stop: () => void } | null>(null);
  React.useEffect(() => {
    const element = bridge.getElement(part);
    if (optionObserver.current?.element === element) return;
    optionObserver.current?.stop();
    optionObserver.current = element
      ? {
          element,
          stop: observeUIFnNativeSelectOptions(element, () => {
            syncUIFnNativeSelectOptions(element, bridge.getSnapshot().state);
          }),
        }
      : null;
  });
  React.useEffect(() => () => {
    optionObserver.current?.stop();
    optionObserver.current = null;
  }, []);
  if (!defaultContent || typeof defaultContent !== 'object' || defaultContent.kind !== 'select-options') return undefined;
  return defaultContent.options.map((entry) => (entry.kind === 'optgroup'
    ? <optgroup key={`group:${entry.label}`} label={entry.label}>{entry.options.map(renderOption)}</optgroup>
    : renderOption(entry)));
}

/** The native select part's option rendering and option sync. */
export const reactNativeSelectBehavior: ReactPrimitivePartBehavior = { use: useNativeSelect };
