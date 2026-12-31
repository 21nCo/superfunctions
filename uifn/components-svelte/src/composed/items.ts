import type { Snippet } from 'svelte';
import type { HTMLAttributes } from 'svelte/elements';
import type { ComponentRecipeDensity, ComponentRecipeSize, ComponentRecipeVariant } from '@uifn/recipes/component';

/** Spread on the app's own Dialog or Menu button or link. */
export type ComposedTriggerProps = Pick<
  HTMLAttributes<HTMLElement>,
  'aria-controls' | 'aria-expanded' | 'aria-haspopup' | 'aria-label' | 'onclick' | 'oncontextmenu'
> & { 'data-uifn-trigger-control': string };

/** One entry of a composed Select, Combobox or Menu. `value` is the item's key and must be unique. */
export interface ComposedItem {
  readonly value: string;
  readonly label: string;
  readonly disabled?: boolean;
  /** Items that share a group render together under a group label, in the order the group first appears. */
  readonly group?: string;
  /** Leading icon; render an `aria-hidden` svg. */
  readonly icon?: Snippet;
  /** Keyboard hint shown at the end of a Menu item, such as `⌘K`. */
  readonly shortcut?: string;
  /** Menu only. A link item keeps the browser's native navigation. */
  readonly href?: string;
  readonly target?: string;
  readonly rel?: string;
  /** Menu only. Marks a destructive action. */
  readonly tone?: 'danger';
}

/** One tab of a composed Tabs. `content` renders the tab's panel unless Tabs gets a `panel` snippet. */
export interface ComposedTab {
  readonly value: string;
  readonly label: string;
  readonly disabled?: boolean;
  readonly icon?: Snippet;
  readonly content?: Snippet;
}

/** Recipe props every composed component forwards to each styled part it renders. */
export interface ComposedRecipeProps {
  size?: ComponentRecipeSize;
  variant?: ComponentRecipeVariant;
  density?: ComponentRecipeDensity;
}

export interface ComposedSection<TItem extends ComposedItem = ComposedItem> {
  readonly group: string | undefined;
  readonly items: readonly TItem[];
}

/**
 * Groups items by `group`, keeping the order in which each group (and the ungrouped items) first appears,
 * so keyboard order matches the rendered order.
 */
export function composedSections<TItem extends ComposedItem>(items: readonly TItem[]): ComposedSection<TItem>[] {
  const sections = new Map<string | undefined, TItem[]>();
  for (const item of items) {
    const key = item.group || undefined;
    const section = sections.get(key);
    if (section) section.push(item);
    else sections.set(key, [item]);
  }
  return [...sections].map(([group, sectionItems]) => ({ group, items: sectionItems }));
}

/** The items in rendered order, reduced to the fields the headless selection controllers read. */
export function composedSelectionItems(sections: readonly ComposedSection[]): { value: string; label: string; disabled: boolean; group?: string }[] {
  return sections.flatMap((section) => section.items.map((item) => ({
    value: item.value,
    label: item.label,
    disabled: item.disabled ?? false,
    ...(section.group === undefined ? {} : { group: section.group }),
  })));
}

/** A selection value from a headless controller as a single key, or null. */
export function singleComposedValue(value: unknown): string | null {
  const next = Array.isArray(value) ? value[0] : value;
  return typeof next === 'string' ? next : typeof next === 'number' ? String(next) : null;
}
