import { advanceTypeahead, findTypeaheadMatch, isUIFnPrintableKey, type ListCollection } from '../algorithms';
import type { UIFnEnvironment } from '../environment';
import type { UIFnPartEvent } from '../parts';
import { EMPTY_UIFN_TYPEAHEAD } from './navigation';
import {
  createUIFnSelectionPrimitiveController as createSelectionController,
  type UIFnSelectionController,
  type UIFnSelectionFilter,
  type UIFnSelectionInputs,
  type UIFnSelectionItemInput,
  type UIFnSelectionPrimitiveConfig,
} from './selection-control';

// A key pressed with Control, Alt or Meta is a shortcut, not text typed at the list. Firefox on Windows reports AltGr as
// Control and Alt, and a Control and Alt shortcut as AltGr. A plain Alt keydown makes it a shortcut.
function modifiedKey(key: string, event: UIFnPartEvent | undefined, altHeld: boolean): boolean {
  if (event?.altGraph && !altHeld && event.ctrlKey && event.altKey && !event.metaKey && !/^[a-z0-9]$/i.test(key)) return false;
  return Boolean(event?.ctrlKey || event?.altKey || event?.metaKey);
}

interface SelectionTypeaheadOptions {
  searchOptions(): { collection: ListCollection<unknown, string>; locale: string; now: number };
  isDisabled(): boolean;
  isOpen(): boolean;
  imeKey(event?: UIFnPartEvent): boolean;
  applyMatch(key: string): void;
  focusMatch(event: UIFnPartEvent | undefined, part: string, key: string): void;
}

export type SelectionTypeaheadFactory = (options: SelectionTypeaheadOptions) => ReturnType<typeof createSelectionTypeahead>;

function createSelectionTypeahead(
  { searchOptions, isDisabled, isOpen, imeKey, applyMatch, focusMatch }: SelectionTypeaheadOptions,
  controlSpaceToggles: boolean,
) {
  // Choosing, closing or moving with another key starts the search afresh.
  let typeahead = EMPTY_UIFN_TYPEAHEAD;
  // The item that typing this character moves to, or null when no enabled item starts with what was typed.
  const typeaheadMatch = (key: string, currentKey: string | null): string | null => {
    const options = searchOptions();
    const lower = key.toLocaleLowerCase(options.locale);
    // Some letters (İ) become two characters in lower case; those stay as typed, so a repeat is still seen as one.
    const typed = Array.from(lower).length === 1 ? lower : key;
    const next = advanceTypeahead(typeahead, typed, options);
    // The same character typed again after the timeout still cycles; what follows it starts from that one character.
    const repeated = next.query === typed && typeahead.query !== ''
      && Array.from(typeahead.query).every((character) => character === typed);
    typeahead = next;
    const query = repeated ? typed + typed : next.query;
    // With no current item, a search that finds nothing is told apart from one the current item already matches.
    if (findTypeaheadMatch({ ...options, query, currentKey: null }) === null) return null;
    return findTypeaheadMatch({ ...options, query, currentKey });
  };
  // Space chooses the item, unless it continues a search under way that an item matches ("new y" for New York).
  const continuesSearch = (): boolean => {
    if (typeahead.query === '') return false;
    const options = searchOptions();
    const { query } = advanceTypeahead(typeahead, ' ', options);
    return query !== ' ' && findTypeaheadMatch({ ...options, query, currentKey: null }) !== null;
  };
  const typesAhead = (key: string): boolean => !isDisabled()
    && (key === ' ' ? continuesSearch() : isUIFnPrintableKey(key));
  const modifiedSpace = (key: string, event?: UIFnPartEvent): boolean =>
    key === ' ' && Boolean(event?.ctrlKey || event?.altKey || event?.metaKey);
  // Leave the shortcut uncancelled and keep the prefix. Control+Space alone can toggle a multi-select Listbox item.
  const ignoresModifiedSpace = (event?: UIFnPartEvent, itemPart?: string): boolean =>
    imeKey(event) || !(controlSpaceToggles && itemPart && event?.ctrlKey && !event.altKey && !event.metaKey && !event.shiftKey);
  const moveByTyping = (key: string, currentKey: string | null): string | null => {
    const match = typeaheadMatch(key, currentKey);
    if (match === null) return currentKey;
    applyMatch(match);
    return match;
  };

  let altHeld = false;
  const clearAlt = () => { altHeld = false; };
  const rememberAlt = (key: string, event?: UIFnPartEvent) => {
    if (key === 'Alt') altHeld = true;
    else if (key === 'AltGraph' || !event?.altKey) clearAlt();
  };
  const blocksTyping = (key: string, event?: UIFnPartEvent): boolean => imeKey(event) || modifiedKey(key, event, altHeld);
  let nativeSpaceTarget: unknown;
  const clearNativeSpace = () => { nativeSpaceTarget = undefined; };
  return {
    reset() { typeahead = EMPTY_UIFN_TYPEAHEAD; },
    blur() { clearAlt(); clearNativeSpace(); },
    clearNativeSpace,
    ignoreClick(event?: UIFnPartEvent): boolean {
      if (!nativeSpaceTarget || event?.currentTarget !== nativeSpaceTarget) return false;
      clearNativeSpace();
      return true;
    },
    handleKeyDown(key: string, currentKey: string | null, event?: UIFnPartEvent, itemPart?: string) {
      if (modifiedSpace(key, event)) return ignoresModifiedSpace(event, itemPart) ? currentKey : undefined;
      if (typesAhead(key)) return blocksTyping(key, event) ? currentKey : moveByTyping(key, currentKey);
    },
    // Cancel a typed key so page shortcuts do not run. At an item, focus moves to the match at once.
    handleEvent(event: UIFnPartEvent | undefined, currentKey: string | null, itemPart?: string): boolean {
      const key = event?.key ?? '';
      rememberAlt(key, event);
      if (key === ' ' || key === 'Enter') clearNativeSpace();
      if (modifiedSpace(key, event)) {
        // Native buttons click on Space release even with modifiers. The click may arrive without those modifiers.
        const target = event?.currentTarget as { tagName?: string; type?: string } | undefined;
        const nativeButton = target?.tagName === 'BUTTON'
          || (target?.tagName === 'INPUT' && /^(button|submit|reset|image)$/.test(target.type ?? ''));
        // A closed trigger still opens through the browser's click.
        if (nativeButton && (itemPart || isOpen())) {
          nativeSpaceTarget = target;
        }
        return ignoresModifiedSpace(event, itemPart);
      }
      if (!typesAhead(key)) return false;
      if (blocksTyping(key, event)) return true;
      event?.preventDefault?.();
      const next = moveByTyping(key, currentKey);
      if (itemPart && next && next !== currentKey) focusMatch(event, itemPart, next);
      return true;
    },
  };
}

export function createUIFnSelectionPrimitiveController<TItem = UIFnSelectionItemInput>(
  config: UIFnSelectionPrimitiveConfig,
  inputs: UIFnSelectionInputs<TItem> & { readonly filter?: UIFnSelectionFilter } = {},
  env: UIFnEnvironment = {},
): UIFnSelectionController<TItem> {
  const multiple = config.mode ? config.mode === 'multiple' : inputs.multiple;
  const controlSpaceToggles = config.primitive === 'Listbox' && multiple === true;
  return createSelectionController(config, inputs, env, config.typeahead
    ? (options) => createSelectionTypeahead(options, controlSpaceToggles)
    : undefined);
}
