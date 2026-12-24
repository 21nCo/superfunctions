import { onDestroy } from 'svelte';
import { fieldsBeingReset } from './props.js';

type TextField = HTMLInputElement | HTMLTextAreaElement;

interface TypedTextOptions<TValue> {
  read(): TValue;
  store(text: string): void;
  hasDefault(): boolean;
}

/**
 * The text a person types in an Input or Textarea. In a field the app gives no value it stays the field's own: handed
 * on as the field's value, it would take the place of an input's default.
 *
 * A form reset takes typed text back, also from an app that binds the value, and puts a field with a defaultValue on
 * that. Any other value is the app's and stands: the field shows it again.
 */
export function createSvelteTypedText<TValue>({ read, store, hasDefault }: TypedTextOptions<TValue>) {
  let typed: string | undefined;
  /** The app gave a value once, so from then on the value is the app's. */
  let given = false;
  /** The value is what a person typed, or what the app made of it as it came in. */
  let edited = false;
  let justTyped = false;
  let handedOn: TValue | undefined;
  let field: TextField | undefined;
  let form: HTMLFormElement | null = null;

  const onReset = (event: Event) => {
    const node = field!;
    // Read before the app's own reset handlers run.
    const before = read();
    const shown = node.value;
    const resets = edited || hasDefault();
    fieldsBeingReset.add(node);
    // The browser puts the defaults back after the event.
    setTimeout(() => {
      fieldsBeingReset.delete(node);
      if (!form || event.defaultPrevented) return;
      const value = read();
      if (value === before && resets) {
        if (node.value === shown) return;
        typed = node.value;
        edited = false;
        store(typed);
      } else if (value !== undefined && value !== null && node.value !== String(value)) {
        node.value = String(value);
      }
    });
  };
  const follow = (node: Element | null) => {
    const next = (node as TextField | null)?.form ?? null;
    if (node) field = node as TextField;
    if (next === form) return;
    form?.removeEventListener('reset', onReset, true);
    form = next;
    form?.addEventListener('reset', onReset, true);
  };
  onDestroy(() => follow(null));

  return {
    follow,
    take(node: TextField) {
      follow(node);
      typed = node.value;
      edited = justTyped = true;
      store(typed);
    },
    /** The value to hand on. */
    handOn(value: TValue): TValue | undefined {
      if (value !== handedOn) edited = justTyped;
      handedOn = value;
      justTyped = false;
      if (value !== undefined && value !== typed) given = true;
      if (given) return value;
      if (value === undefined && typed !== undefined) {
        typed = undefined;
        // Either the app took the text away, or its props were rebuilt and never had a value. An input was always
        // emptied then, a textarea never; with a defaultValue the text is the person's.
        if (field!.localName === 'input' && !hasDefault()) field!.value = '';
      }
      return undefined;
    },
  };
}
