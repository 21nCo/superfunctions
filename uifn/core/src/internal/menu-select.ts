import type { UIFnPartEvent } from '../parts';
import type { MenuItem, MenuItemSelectEvent, MenuSelectProps } from '../primitives/menu';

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

interface FocusedElement {
  readonly tagName?: string;
  readonly href?: unknown;
  getAttribute?: (name: string) => string | null;
  click?: () => void;
}

/** Clicks the focused element if it is this item, rendered as a native button or link. */
function clickNativeItem(event: UIFnPartEvent, value: string): boolean {
  const currentTarget = event.currentTarget as {
    getRootNode?: () => { readonly activeElement?: FocusedElement | null };
  } | null | undefined;
  const focused = currentTarget?.getRootNode?.().activeElement;
  // Matched by value: generated ids can be equal for different values.
  if (!focused?.click || focused.getAttribute?.('data-value') !== value) return false;
  if (focused.tagName !== 'BUTTON' && !(focused.tagName === 'A' && focused.href)) return false;
  focused.click();
  return true;
}

/**
 * Handles a menu content key so that one Enter or Space press activates one item. The press is cancelled, so the menu
 * content around a submenu skips it. An item rendered as a native button or link loses the browser's click with it, so
 * it is clicked here and its click handler activates it. Returns the item to focus, if any.
 */
export function handleMenuContentKey(
  event: UIFnPartEvent | undefined,
  getState: () => { readonly items: readonly MenuItem[]; readonly activeItem: string | null },
  handleKey: (key: string) => string | null,
): string | null {
  const key = event?.key ?? '';
  if (!event || (key !== 'Enter' && key !== ' ')) return handleKey(key);
  if (event.defaultPrevented) return null;
  const { items, activeItem } = getState();
  if (activeItem === null || !items.some((item) => item.id === activeItem && !item.disabled)) return handleKey(key);
  event.preventDefault?.();
  return clickNativeItem(event, activeItem) ? getState().activeItem : handleKey(key);
}
