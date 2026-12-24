import { onDestroy } from 'svelte';
import { fieldsBeingReset } from './props.js';

type TextField = HTMLInputElement | HTMLTextAreaElement;

/**
 * The text a person types in an Input or Textarea. In a field the app gives no value it stays the field's own: handed
 * on as the field's value, it would take the place of an input's default. A form reset takes it back, also from an app
 * that binds the value.
 */
export function createSvelteTypedText<TValue>(read: () => TValue, store: (text: string) => void) {
  let typed: string | undefined;
  /** The app gave a value once, so from then on the value is the app's. */
  let given = false;
  let field: TextField | undefined;
  let form: HTMLFormElement | null = null;

  const take = (node: TextField) => {
    field = node;
    follow(node.form);
    typed = node.value;
    store(typed);
  };
  const onReset = (event: Event) => {
    const node = field!;
    const before = read();
    fieldsBeingReset.add(node);
    // The browser puts the defaults back after the event.
    setTimeout(() => {
      fieldsBeingReset.delete(node);
      if (form && !event.defaultPrevented && read() === before) take(node);
    });
  };
  const follow = (next: HTMLFormElement | null) => {
    if (next === form) return;
    form?.removeEventListener('reset', onReset);
    form = next;
    form?.addEventListener('reset', onReset);
  };
  onDestroy(() => follow(null));

  return {
    take,
    /** The value to hand on. Without `keep`, a field whose text the app takes away becomes empty. */
    handOn(value: TValue, keep: boolean): TValue | undefined {
      if (value !== undefined && value !== typed) given = true;
      if (given) return value;
      if (value === undefined && typed !== undefined) {
        typed = undefined;
        if (!keep) field!.value = '';
      }
      return undefined;
    },
  };
}
