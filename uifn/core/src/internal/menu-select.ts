import type { UIFnPartEvent } from '../parts';
import type { MenuItem, MenuItemSelectEvent, MenuSelectProps } from '../primitives/menu';
import { clickUIFnNativePart } from './runtime/focus';
import { hasUIFnChildren } from '../primitives/navigation';

/**
 * Item selection shared by the menu controllers. `choose` reports the chosen item and returns whether the menu
 * closes: `closeOnSelect` decides, unless the handler prevents the event.
 */
export function createMenuSelection(props: MenuSelectProps) {
  let closeOnSelect = props.closeOnSelect;
  return {
    update(inputs: MenuSelectProps): void {
      if ('closeOnSelect' in inputs) closeOnSelect = inputs.closeOnSelect;
    },
    choose(value: string): boolean {
      let defaultPrevented = false;
      const event: MenuItemSelectEvent = {
        type: 'select',
        value,
        get defaultPrevented() { return defaultPrevented; },
        preventDefault() { defaultPrevented = true; },
      };
      props.onItemSelect?.(event);
      return !defaultPrevented && (closeOnSelect ?? true);
    },
  };
}

/**
 * Lets one Enter or Space press activate one menu item. The press is cancelled, so the menu content around a submenu
 * skips it; an item rendered as a native button or link gets its click here instead, and that click chooses it.
 * Returns whether the caller still handles the key: false for a press that was already cancelled or became a click.
 */
export function claimMenuActivation(
  event: UIFnPartEvent | undefined,
  state: { readonly items: readonly MenuItem[]; readonly activeItem: string | null },
  itemId: (value: string) => string,
): boolean {
  if (event?.key !== 'Enter' && event?.key !== ' ') return true;
  if (event.defaultPrevented) return false;
  const active = state.items.find((item) => item.id === state.activeItem);
  if (!active || active.disabled) return true;
  event.preventDefault?.();
  return hasUIFnChildren(state.items, active.id) || !clickUIFnNativePart(event, itemId(active.id));
}
