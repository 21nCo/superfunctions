import { createStateChannel } from '../internal/runtime/state-channel';
import { createUIFnError, type UIFnError } from '../errors';
import { createListCollection, reconcileCollectionKey } from '../algorithms/collection';
import { getNextCollectionKey } from '../algorithms/navigation';

export interface ToolbarItem {
  id: string;
  group?: string;
  disabled?: boolean;
}

type ToolbarPart = 'button' | 'link';
type MountedToolbarItem = ToolbarItem & { part?: ToolbarPart };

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
  syncMountedItems: (items: MountedToolbarItem[]) => void;
  focusItem: (itemId: string | null) => void;
  handleKeyDown: (key: string, currentItem?: string | null) => string | null;
  getGroupItems: (group: string) => string[];
}

export interface ToolbarRuntime {
  readonly state: ToolbarState;
  readonly actions: ToolbarActions;
  update: (inputs: Partial<ToolbarProps>) => void;
  isConfiguredDisabled: (id: string) => boolean;
  getTabStop: (part: ToolbarPart) => string | null;
  getTabStopPart: () => ToolbarPart | undefined;
  getPartVersion: () => string;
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
  type Snapshot = ToolbarState & {
    tabStop: string | null;
    tabStopPart?: ToolbarPart;
    mountedItemCount: number | undefined;
  };
  const store = createStateChannel<Snapshot>({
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
  let configuredItems = initialCollection.items;
  let mountedItems: MountedToolbarItem[] | undefined;
  const publicSnapshots = new WeakMap<Snapshot, ToolbarState>();
  function publicState(snapshot: Snapshot) {
    const cached = publicSnapshots.get(snapshot);
    if (cached) return cached;
    const { tabStop: _tabStop, tabStopPart: _tabStopPart, mountedItemCount: _mountedItemCount, ...state } = snapshot;
    const published = Object.freeze(state);
    publicSnapshots.set(snapshot, published);
    return published;
  }

  const partFor = (id: string | null) => mountedItems?.find((item) => item.id === id)?.part;

  function syncItems(inputs: Partial<ToolbarProps> = {}, configurationChanged = false) {
    const state = store.getQueuedState();
    const disabled = inputs.disabled ?? state.disabled;
    const configuredById = new Map(configuredItems.map((item) => [item.id, item]));
    const mounted = mountedItems?.map(({ part: _part, ...item }) => {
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
      tabStopPart: partFor(tabStop),
      mountedItemCount: mounted?.length,
    });
  }

  const actions: ToolbarActions = {
    registerItem(item) {
      if (!configuredItems.some((entry) => entry.id === item.id)) actions.setItems([...configuredItems, item]);
    },
    setItems(nextItems) {
      configuredItems = collection(nextItems).items;
      syncItems({}, true);
    },
    syncMountedItems(nextItems) {
      // Validate first so an invalid update cannot poison the next synchronization.
      collection(nextItems);
      mountedItems = [...nextItems];
      syncItems();
    },
    focusItem(itemId) {
      const state = store.getQueuedState();
      if (itemId !== null && !collection(state.items, state.disabled).enabledKeys.includes(itemId)) return;

      const isMounted = itemId !== null && state.items
        .slice(0, state.mountedItemCount)
        .some((item) => item.id === itemId);
      const tabStop = state.mountedItemCount === undefined || isMounted ? itemId : state.tabStop;
      store.patchState({ focusedItem: itemId, tabStop, tabStopPart: partFor(tabStop) });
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
        tabStopPart: partFor(nextItem),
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
      return publicState(store.getState());
    },
    actions,
    update(inputs) {
      if ('items' in inputs) configuredItems = collection(inputs.items).items;
      syncItems({
        orientation: 'orientation' in inputs ? inputs.orientation ?? 'horizontal' : undefined,
        loop: 'loop' in inputs ? inputs.loop ?? true : undefined,
        dir: 'dir' in inputs ? inputs.dir ?? 'ltr' : undefined,
        disabled: 'disabled' in inputs ? inputs.disabled ?? false : undefined,
      }, 'items' in inputs);
    },
    isConfiguredDisabled: (id) => Boolean(configuredItems.find((item) => item.id === id)?.disabled),
    getTabStop(part) {
      const { tabStop, tabStopPart } = store.getState();
      return tabStopPart && tabStopPart !== part ? null : tabStop;
    },
    getTabStopPart: () => store.getState().tabStopPart,
    getPartVersion() {
      const { tabStop, tabStopPart } = store.getState();
      // Mounted controls report the disabled state they render, so re-enabling a configured item can leave public
      // state unchanged; the configured flags feed part props and must invalidate them on their own. Only which items
      // are disabled matters, so their order is left out.
      const configuredDisabled = configuredItems.filter((item) => item.disabled).map((item) => item.id).sort();
      return JSON.stringify([tabStop === null ? null : `${tabStopPart ?? ''}:${tabStop}`, configuredDisabled]);
    },
    getState: () => publicState(store.getState()),
    subscribe: (callback) => store.subscribe((snapshot) => callback(publicState(snapshot))),
    destroy: store.destroy,
  };
}
