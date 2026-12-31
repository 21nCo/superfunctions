import * as React from 'react';
import type { MenuItemSelectEvent } from '@uifn/core/primitives/menu';
import type { ReactPrimitivePartBehavior, ReactPrimitivePartBehaviorContext } from './compound';

/** An item's `onSelect` is the menu's select event, not the DOM event of the same name, which reports selected text. */
export type ReactItemSelectProps<TProps> = Omit<TProps, 'onSelect'> & {
  /** Called when this item is chosen by click, Enter or Space, before the root's `onItemSelect`. */
  readonly onSelect?: (event: MenuItemSelectEvent) => void;
};

function useItemSelect({ bridge, value, props }: ReactPrimitivePartBehaviorContext): undefined {
  const onSelect = props.onSelect as ReactItemSelectProps<unknown>['onSelect'];
  delete props.onSelect;
  React.useEffect(
    () => (onSelect ? bridge.itemSelect?.add(String(value), onSelect) : undefined),
    [bridge, value, onSelect],
  );
  return undefined;
}

/** Adds an item's `onSelect` to the menu's select handlers. */
export const reactItemSelectBehavior: ReactPrimitivePartBehavior = { use: useItemSelect };
