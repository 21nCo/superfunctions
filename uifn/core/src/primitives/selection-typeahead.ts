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
function modifiedKey(event: UIFnPartEvent | undefined, altHeld: boolean): boolean {
  if (event?.altGraph && !altHeld && event.ctrlKey && event.altKey && !event.metaKey && !/^[a-z0-9]$/i.test(event.key ?? '')) return false;
  return Boolean(event?.ctrlKey || event?.altKey || event?.metaKey);
}

interface SelectionTypeaheadOptions {
  searchOptions(): { collection: ListCollection<unknown, string>; locale: string; now: number };
  isDisabled(): boolean;
  imeKey(event?: UIFnPartEvent): boolean;
  applyMatch(key: string): void;
  focusMatch(event: UIFnPartEvent | undefined, part: string, key: string): void;
}

export type SelectionTypeaheadFactory = typeof createSelectionTypeahead;

function createSelectionTypeahead({ searchOptions, isDisabled, imeKey, applyMatch, focusMatch }: SelectionTypeaheadOptions) {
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
  const typesAhead = (key: string, event?: UIFnPartEvent): boolean => !isDisabled()
    && (key === ' ' ? !(event?.ctrlKey || event?.altKey || event?.metaKey) && continuesSearch() : isUIFnPrintableKey(key));
  const moveByTyping = (key: string, currentKey: string | null): string | null => {
    const match = typeaheadMatch(key, currentKey);
    if (match === null) return currentKey;
    applyMatch(match);
    return match;
  };

  let altHeld = false;
  const clearAlt = () => { altHeld = false; };
  return {
    reset() { typeahead = EMPTY_UIFN_TYPEAHEAD; },
    clearAlt,
    handleKeyDown(key: string, currentKey: string | null, event?: UIFnPartEvent) {
      if (typesAhead(key, event)) return moveByTyping(key, currentKey);
    },
    // Cancel a typed key so page shortcuts do not run. At an item, focus moves to the match at once.
    handleEvent(event: UIFnPartEvent | undefined, currentKey: string | null, itemPart?: string): boolean {
      const key = event?.key ?? '';
      if (key === 'Alt') altHeld = true;
      else if (key === 'AltGraph' || !event?.altKey) clearAlt();
      if (!typesAhead(key, event)) return false;
      if (imeKey(event) || modifiedKey(event, altHeld)) return true;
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
  return createSelectionController(config, inputs, env, config.typeahead ? createSelectionTypeahead : undefined);
}
