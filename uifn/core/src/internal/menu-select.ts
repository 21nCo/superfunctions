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
  readonly id?: string;
  readonly href?: unknown;
  readonly type?: string;
  readonly isContentEditable?: boolean;
  getAttribute?: (name: string) => string | null;
  click?: () => void;
}

interface MenuKeyState {
  readonly items: readonly MenuItem[];
  readonly activeItem: string | null;
}

const NATIVE_CONTROLS = ['BUTTON', 'INPUT', 'SELECT', 'SUMMARY', 'TEXTAREA'];
const CONTROL_ROLE = /^(?:button|checkbox|combobox|link|listbox|option|radio|searchbox|slider|spinbutton|switch|tab|textbox|treeitem)$/;

/** The menu content or a wrapper inside it can have focus too; only an element with its own keys is a control. */
function isOtherControl(focused: FocusedElement, contentId: string | undefined): boolean {
  const role = focused.getAttribute?.('role') ?? '';
  if (role.startsWith('menuitem')) return false;
  // The trigger is outside the content, so a press that reaches the content was not meant for it.
  if (contentId && focused.getAttribute?.('aria-controls') === contentId) return false;
  const tagName = focused.tagName ?? '';
  return NATIVE_CONTROLS.includes(tagName)
    || (tagName === 'A' && Boolean(focused.href))
    // A custom element hides which of its own elements has focus.
    || (tagName.includes('-') && role !== 'menu')
    || focused.isContentEditable === true
    || CONTROL_ROLE.test(role);
}

function isItemElement(focused: FocusedElement, value: string, items: readonly MenuItem[], ids: readonly string[]): boolean {
  const focusedValue = focused.getAttribute?.('data-value');
  if (focusedValue === value) return true;
  // An app can override data-value. Generated ids are fixed, but can be equal for different values.
  return ids.includes(focused.id ?? '') && !items.some((item) => item.id === focusedValue);
}

function isButton({ tagName, type }: FocusedElement): boolean {
  return tagName === 'BUTTON' || (tagName === 'INPUT' && ['button', 'image', 'reset', 'submit'].includes(type ?? ''));
}

/**
 * Handles a menu content key so that one Enter or Space press activates one item. The press is cancelled, so the menu
 * content around a submenu skips it. An item rendered as a native button or link loses the browser's click with it, so
 * it is clicked here and its click handler activates it. The browser keeps a press on another control in the menu, and
 * Enter with a modifier key on a link, whose click then activates the item. Returns the item to focus, if any.
 */
export function handleMenuContentKey(
  event: UIFnPartEvent | undefined,
  getState: () => MenuKeyState,
  itemIds: (value: string) => readonly string[],
  handleKey: (key: string) => string | null,
): string | null {
  const key = event?.key ?? '';
  if (!event || (key !== 'Enter' && key !== ' ')) return handleKey(key);
  if (event.defaultPrevented) return null;
  const content = event.currentTarget as {
    readonly id?: string;
    getRootNode?: () => { readonly activeElement?: FocusedElement | null };
  } | null | undefined;
  const focused = content?.getRootNode?.().activeElement;
  if (focused && isOtherControl(focused, content?.id)) return null;
  const { items, activeItem } = getState();
  if (activeItem === null || !items.some((item) => item.id === activeItem && !item.disabled)) return handleKey(key);
  const element = focused && isItemElement(focused, activeItem, items, itemIds(activeItem)) ? focused : null;
  const link = element?.tagName === 'A' && Boolean(element.href);
  if (link && key === 'Enter' && (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey)) return null;
  event.preventDefault?.();
  if (!element?.click || !(link || isButton(element))) return handleKey(key);
  element.click();
  return getState().activeItem;
}
