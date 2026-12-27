import { createEffect, onCleanup, splitProps, useContext, type Context } from 'solid-js';
import type { MenuItemSelectEvent } from '@uifn/core/primitives/menu';
import type { SolidPrimitiveContextValue } from './compound.jsx';

/** An item's `onSelect` is the menu's select event, not the DOM event of the same name, which reports selected text. */
export type SolidItemSelectProps<TProps> = Omit<TProps, 'onSelect'> & {
  /** Called when this item is chosen by click, Enter or Space, before the root's `onItemSelect`. */
  readonly onSelect?: (event: MenuItemSelectEvent) => void;
};

/** Adds an item's `onSelect` to the menu's select handlers and returns the props without it. */
export function useSolidItemSelect<TInputs extends object>(
  context: Context<SolidPrimitiveContextValue<TInputs> | undefined>,
  props: SolidItemSelectProps<{ readonly value: string }>,
): { readonly value: string } {
  const handlers = useContext(context)?.bridge.itemSelect;
  const [own, partProps] = splitProps(props, ['onSelect']);
  createEffect(() => {
    if (own.onSelect && handlers) onCleanup(handlers.add(props.value, own.onSelect));
  });
  return partProps;
}
