import { createStateChannel } from '../internal/runtime/state-channel';
import { createUIFnError, type UIFnError } from '../errors';
import { createListCollection, reconcileCollectionKey } from '../algorithms/collection';
import { getNextCollectionKey } from '../algorithms/navigation';

export interface ToolbarItem {
  id: string;
  group?: string;
  disabled?: boolean;
}

export interface ToolbarProps {
  orientation?: 'horizontal' | 'vertical';
  items?: ToolbarItem[];
  loop?: boolean;
  dir?: 'ltr' | 'rtl';
  disabled?: boolean;
  ariaLabel?: string;
}

export interface ToolbarState {
  orientation: 'horizontal' | 'vertical';
  loop: boolean;
  dir: 'ltr' | 'rtl';
  disabled: boolean;
  items: ToolbarItem[];
  focusedItem: string | null;
  groups: Record<string, string[]>;
  lastError: UIFnError | null;
}

export interface ToolbarActions {
  registerItem: (item: ToolbarItem) => void;
  setItems: (items: ToolbarItem[]) => void;
  syncMountedItems: (items: ToolbarItem[]) => void;
  focusItem: (itemId: string | null) => void;
  handleKeyDown: (key: string, currentItem?: string | null) => string | null;
  getGroupItems: (group: string) => string[];
}

export interface ToolbarRuntime {
  readonly state: ToolbarState;
  readonly actions: ToolbarActions;
  update: (inputs: Partial<ToolbarProps>) => void;
  isConfiguredDisabled: (id: string) => boolean;
  getTabStop: () => string | null;
  getState: () => ToolbarState;
  subscribe: (callback: (state: ToolbarState) => void) => () => void;
  destroy: () => void;
}

function collection(items: readonly ToolbarItem[] | undefined, disabled = false) {
  return createListCollection({
    items: items ?? [],
    getKey: (item: ToolbarItem) => item.id,
    getTextValue: (item: ToolbarItem) => item.id,
    isDisabled: (item: ToolbarItem) => disabled || Boolean(item.disabled),
  });
}

function resolveGroups(items: ToolbarItem[]): Record<string, string[]> {
  return items.reduce<Record<string, string[]>>((acc, item) => {
    if (!item.group) {
      return acc;
    }

    const existing = acc[item.group] ?? [];
    acc[item.group] = [...existing, item.id];
    return acc;
  }, {});
}

export function createToolbarRuntime(props: ToolbarProps): ToolbarRuntime {
  const initialCollection = collection(props.items, props.disabled);
  const items = [...initialCollection.items];
  const enabledItems = [...initialCollection.enabledKeys];
  const store = createStateChannel<ToolbarState & {
    tabStop: string | null;
    mountedItemCount: number | undefined;
  }>({
    orientation: props.orientation ?? 'horizontal',
    loop: props.loop ?? true,
    dir: props.dir ?? 'ltr',
    disabled: props.disabled ?? false,
    items,
    focusedItem: enabledItems[0] ?? null,
    tabStop: enabledItems[0] ?? null,
    mountedItemCount: undefined,
    groups: resolveGroups(items),
    lastError: null,
  });
  let configuredItems = props.items ? [...props.items] : undefined;
  let mountedItems: ToolbarItem[] | undefined;

  function syncItems(inputs: Partial<ToolbarProps> = {}, configurationChanged = false) {
    const state = store.getQueuedState();
    const disabled = inputs.disabled ?? state.disabled;
    const configuredById = new Map(configuredItems?.map((item) => [item.id, item]));
    const mounted = mountedItems?.map((item) => {
      const configured = configuredById.get(item.id);
      configuredById.delete(item.id);
      return { ...configured, ...item, disabled: Boolean(configured?.disabled || item.disabled) };
    });
    // Configured items can be focused programmatically even while unmounted.
    const nextCollection = collection([...(mounted ?? []), ...configuredById.values()], disabled);
    const nextItems = [...nextCollection.items];
    const itemsChanged = configurationChanged || nextItems.length !== state.items.length || nextItems.some((item, index) => {
      const previous = state.items[index];
      return item.id !== previous?.id || item.group !== previous.group || Boolean(item.disabled) !== Boolean(previous.disabled);
    });
    const roving = mounted ? collection(mounted, disabled) : nextCollection;
    const focusedItem = itemsChanged || disabled !== state.disabled
      ? reconcileCollectionKey(nextCollection, {
        previousKey: state.focusedItem,
        previousIndex: state.items.findIndex((item) => item.id === state.focusedItem),
      })
      : state.focusedItem;
    const tabStop = mounted ? reconcileCollectionKey(roving, {
      previousKey: focusedItem !== null && roving.enabledKeys.includes(focusedItem) ? focusedItem : state.tabStop,
      previousIndex: state.items.findIndex((item) => item.id === state.tabStop),
    }) : focusedItem;
    store.patchState({
      orientation: inputs.orientation ?? state.orientation,
      loop: inputs.loop ?? state.loop,
      dir: inputs.dir ?? state.dir,
      disabled,
      items: itemsChanged ? nextItems : state.items,
      groups: itemsChanged ? resolveGroups(nextItems) : state.groups,
      focusedItem,
      tabStop,
      mountedItemCount: mounted?.length,
    });
  }

  const actions: ToolbarActions = {
    registerItem(item) {
      const existing = configuredItems ?? [];
      if (!existing.some((entry) => entry.id === item.id)) actions.setItems([...existing, item]);
    },
    setItems(nextItems) {
      configuredItems = [...nextItems];
      syncItems({}, true);
    },
    syncMountedItems(nextItems) {
      mountedItems = [...nextItems];
      syncItems();
    },
    focusItem(itemId) {
      const state = store.getQueuedState();
      if (itemId !== null && !collection(state.items, state.disabled).enabledKeys.includes(itemId)) return;

      const isMounted = itemId !== null && state.items
        .slice(0, state.mountedItemCount)
        .some((item) => item.id === itemId);
      store.patchState({
        focusedItem: itemId,
        tabStop: state.mountedItemCount === undefined || isMounted ? itemId : state.tabStop,
      });
    },
    handleKeyDown(key, currentItem) {
      const state = store.getState();
      const arrows = state.orientation === 'vertical' ? ['ArrowUp', 'ArrowDown'] : ['ArrowLeft', 'ArrowRight'];
      if (key !== 'Home' && key !== 'End' && !arrows.includes(key)) return null;
      const currentCollection = collection(state.items.slice(0, state.mountedItemCount), state.disabled);
      if (currentCollection.enabledKeys.length === 0) {
        return null;
      }
      const current = currentItem ?? state.tabStop ?? currentCollection.enabledKeys[0] ?? null;
      const nextItem = getNextCollectionKey({
        collection: currentCollection,
        key,
        currentKey: current,
        orientation: state.orientation,
        direction: state.dir,
        loop: state.loop,
      });
      if (nextItem === null || !currentCollection.enabledKeys.includes(nextItem)) {
        return null;
      }

      store.patchState({
        focusedItem: nextItem,
        tabStop: nextItem,
      });
      return nextItem;
    },
    getGroupItems(group) {
      const state = store.getState();
      const groupItems = state.groups[group];
      if (!groupItems) {
        store.patchState({
          lastError: createUIFnError({
            code: 'UIFN_ERR_INVALID_VALUE',
            package: '@uifn/core',
            component: 'Toolbar',
            message: 'Toolbar orientation and grouping semantics are documented and tested.',
            recoverable: true,
            details: {
              group,
            },
          }),
        });
        return [];
      }

      return groupItems;
    },
  };

  return {
    get state() {
      return store.getState();
    },
    actions,
    update(inputs) {
      if ('items' in inputs) configuredItems = inputs.items ? [...inputs.items] : undefined;
      syncItems({
        orientation: 'orientation' in inputs ? inputs.orientation ?? 'horizontal' : undefined,
        loop: 'loop' in inputs ? inputs.loop ?? true : undefined,
        dir: 'dir' in inputs ? inputs.dir ?? 'ltr' : undefined,
        disabled: 'disabled' in inputs ? inputs.disabled ?? false : undefined,
      }, 'items' in inputs);
    },
    isConfiguredDisabled: (id) => Boolean(configuredItems?.find((item) => item.id === id)?.disabled),
    getTabStop: () => store.getState().tabStop,
    getState: store.getState,
    subscribe: store.subscribe,
    destroy: store.destroy,
  };
}
