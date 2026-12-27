import type { UIFnPartEvent } from '../parts';
import type { MenuItem, MenuItemSelectEvent, MenuSelectProps } from '../primitives/menu';
import type { UIFnNavigationIds } from '../primitives/navigation';

/**
 * Item selection shared by the menu controllers. `choose` reports the chosen item and returns whether the menu
 * closes: `closeOnSelect` decides, unless the handler prevents the event.
 */
export function createMenuSelection(props: MenuSelectProps) {
  let closeOnSelect = props.closeOnSelect;
  // Read from the props on each choice, because an adapter passes live ones, until an update brings another handler.
  let handler: Pick<MenuSelectProps, 'onItemSelect'> = props;
  return {
    update(inputs: MenuSelectProps): void {
      if ('closeOnSelect' in inputs) closeOnSelect = inputs.closeOnSelect;
      if ('onItemSelect' in inputs) handler = { onItemSelect: inputs.onItemSelect };
    },
    choose(value: string): boolean {
      let defaultPrevented = false;
      const event: MenuItemSelectEvent = {
        type: 'select',
        value,
        get defaultPrevented() { return defaultPrevented; },
        preventDefault() { defaultPrevented = true; },
      };
      handler.onItemSelect?.(event);
      return !defaultPrevented && (closeOnSelect ?? true);
    },
  };
}

type ItemSelectHandler = (event: MenuItemSelectEvent) => void;

export interface MenuItemSelectHandlers<TInputs extends MenuSelectProps = MenuSelectProps> {
  /** The inputs to create the menu controller with. */
  readonly inputs: TInputs;
  /** Adds the handler of the item with this value and returns its removal. */
  add(value: string, handler: ItemSelectHandler): () => void;
}

/**
 * Gives each item its own select handler, for adapters whose item component takes one. An item's handler runs before
 * `onItemSelect` and shares its event. When several items have one value, the handler added last runs.
 */
export function createMenuItemSelectHandlers<TInputs extends MenuSelectProps>(
  inputs: TInputs,
): MenuItemSelectHandlers<TInputs> {
  const added: Array<{ readonly value: string; readonly handler: ItemSelectHandler }> = [];
  const onItemSelect: ItemSelectHandler = (event) => {
    added.filter((entry) => entry.value === event.value).at(-1)?.handler(event);
    inputs.onItemSelect?.(event);
  };
  return {
    // The inputs stay live, as an adapter passes them.
    inputs: new Proxy(inputs, {
      get: (target, key) => (key === 'onItemSelect' ? onItemSelect : Reflect.get(target, key)),
    }),
    add(value, handler) {
      const entry = { value, handler };
      added.push(entry);
      return () => {
        const index = added.indexOf(entry);
        if (index >= 0) added.splice(index, 1);
      };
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

const NATIVE_CONTROLS = ['AUDIO', 'BUTTON', 'INPUT', 'SELECT', 'SUMMARY', 'TEXTAREA', 'VIDEO'];
/** The ARIA widget and composite roles that handle keys, and the parts of a grid that take focus. */
const CONTROL_ROLE = /^(?:application|button|checkbox|columnheader|combobox|grid|gridcell|link|listbox|option|radio|radiogroup|row|rowheader|scrollbar|searchbox|slider|spinbutton|switch|tab|tablist|textbox|tree|treegrid|treeitem)$/;

/** The menu content or a wrapper inside it can have focus too; only an element with its own keys is a control. */
function isOtherControl(focused: FocusedElement, ids: UIFnNavigationIds): boolean {
  const role = focused.getAttribute?.('role') ?? '';
  if (role.startsWith('menuitem')) return false;
  // The menu's trigger is outside the content, so a press that reaches the content was not meant for it.
  if (focused.id === ids.id('trigger')) return false;
  const tagName = focused.tagName ?? '';
  return NATIVE_CONTROLS.includes(tagName)
    || (tagName === 'A' && Boolean(focused.href))
    // A custom element hides which of its own elements has focus.
    || (tagName.includes('-') && role !== 'menu')
    || focused.isContentEditable === true
    || CONTROL_ROLE.test(role);
}

function isItemElement(focused: FocusedElement, value: string, items: readonly MenuItem[], ids: UIFnNavigationIds): boolean {
  if (focused.getAttribute?.('data-value') === value) return true;
  // An app can override data-value but not the generated id, which identifies the item unless another value shares it.
  const itemId = ids.id('item', value);
  return (focused.id === itemId || focused.id === ids.id('submenu-trigger', value))
    && !items.some((item) => item.id !== value && ids.id('item', item.id) === itemId);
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
  ids: UIFnNavigationIds,
  handleKey: (key: string) => string | null,
): string | null {
  const key = event?.key ?? '';
  if (!event || (key !== 'Enter' && key !== ' ')) return handleKey(key);
  // A press that belongs to text composition; WebKit sends the confirming Enter with keyCode 229 after it has ended.
  if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return null;
  const content = event.currentTarget as {
    getRootNode?: () => { readonly activeElement?: FocusedElement | null };
  } | null | undefined;
  const focused = content?.getRootNode?.().activeElement;
  if (focused && isOtherControl(focused, ids)) return null;
  const { items, activeItem } = getState();
  if (activeItem === null || !items.some((item) => item.id === activeItem && !item.disabled)) return handleKey(key);
  const element = focused && isItemElement(focused, activeItem, items, ids) ? focused : null;
  const link = element?.tagName === 'A' && Boolean(element.href);
  if (link && key === 'Enter' && (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey)) return null;
  event.preventDefault?.();
  if (!element?.click || !(link || isButton(element))) return handleKey(key);
  element.click();
  return getState().activeItem;
}
