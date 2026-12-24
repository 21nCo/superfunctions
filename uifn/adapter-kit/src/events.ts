import type { UIFnPartEvent } from '@uifn/core/parts';

/** A core part event that keeps the DOM event it was translated from. */
export type UIFnNativePartEvent = UIFnPartEvent & { readonly nativeEvent: Event };

type EventTargetFields = EventTarget & {
  value?: unknown;
  selectionStart?: number | null;
  selectionEnd?: number | null;
};

type EventFields = Event & {
  key?: unknown;
  pointerType?: unknown;
  button?: unknown;
  clientX?: unknown;
  clientY?: unknown;
  altKey?: unknown;
  ctrlKey?: unknown;
  metaKey?: unknown;
  shiftKey?: unknown;
  getModifierState?: (key: string) => boolean;
  relatedTarget?: unknown;
  data?: unknown;
  inputType?: unknown;
  isComposing?: unknown;
  keyCode?: unknown;
  clipboardData?: { getData(type: string): string } | null;
};

/**
 * Translates a DOM event into the part event core handlers read, for adapters that bind DOM listeners directly
 * (Svelte and Solid). Only fields of the expected type are copied; `paste` carries its plain-text clipboard data in
 * `data`, and `defaultPrevented` reads the DOM event live.
 */
export function toUIFnPartEvent(type: string, event: Event): UIFnNativePartEvent {
  const currentTarget = event.currentTarget as EventTargetFields | null;
  const richEvent = event as EventFields;
  let clipboardData: string | undefined;
  if (type === 'paste' && richEvent.clipboardData) {
    try {
      clipboardData = richEvent.clipboardData.getData('text/plain');
    } catch {
      clipboardData = undefined;
    }
  }
  return {
    type,
    nativeEvent: event,
    key: typeof richEvent.key === 'string' ? richEvent.key : undefined,
    pointerType: typeof richEvent.pointerType === 'string' ? richEvent.pointerType : undefined,
    button: typeof richEvent.button === 'number' ? richEvent.button : undefined,
    clientX: typeof richEvent.clientX === 'number' ? richEvent.clientX : undefined,
    clientY: typeof richEvent.clientY === 'number' ? richEvent.clientY : undefined,
    altKey: typeof richEvent.altKey === 'boolean' ? richEvent.altKey : undefined,
    ctrlKey: typeof richEvent.ctrlKey === 'boolean' ? richEvent.ctrlKey : undefined,
    metaKey: typeof richEvent.metaKey === 'boolean' ? richEvent.metaKey : undefined,
    shiftKey: typeof richEvent.shiftKey === 'boolean' ? richEvent.shiftKey : undefined,
    altGraph: richEvent.getModifierState?.('AltGraph'),
    relatedTarget: richEvent.relatedTarget,
    currentTarget,
    isComposing: typeof richEvent.isComposing === 'boolean' ? richEvent.isComposing : undefined,
    keyCode: typeof richEvent.keyCode === 'number' ? richEvent.keyCode : undefined,
    data: clipboardData ?? (typeof richEvent.data === 'string' || richEvent.data === null ? richEvent.data : undefined),
    inputType: typeof richEvent.inputType === 'string' ? richEvent.inputType : undefined,
    value: typeof currentTarget?.value === 'string' ? currentTarget.value : undefined,
    selectionStart: typeof currentTarget?.selectionStart === 'number' || currentTarget?.selectionStart === null
      ? currentTarget.selectionStart
      : undefined,
    selectionEnd: typeof currentTarget?.selectionEnd === 'number' || currentTarget?.selectionEnd === null
      ? currentTarget.selectionEnd
      : undefined,
    get defaultPrevented() {
      return event.defaultPrevented;
    },
    preventDefault: () => event.preventDefault(),
    stopPropagation: () => event.stopPropagation(),
  };
}
