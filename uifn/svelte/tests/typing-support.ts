import { tick } from 'svelte';

export type Field = HTMLInputElement | HTMLTextAreaElement;

/** Wait until Svelte has applied everything an event caused. */
export async function settle(): Promise<void> {
  for (let index = 0; index < 5; index += 1) {
    await tick();
    await Promise.resolve();
  }
}

/** Record every programmatic write to the field's value; what a person types does not go through the setter. */
export function watchWrites(field: Field): { writes: string[]; type(text: string, caret?: number): Promise<void> } {
  const prototype = field instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const native = Object.getOwnPropertyDescriptor(prototype, 'value')!;
  const writes: string[] = [];
  Object.defineProperty(field, 'value', {
    configurable: true,
    get: () => native.get!.call(field),
    set(next: string) {
      writes.push(next);
      native.set!.call(field, next);
    },
  });
  return {
    writes,
    async type(text, caret) {
      native.set!.call(field, text);
      if (caret !== undefined) field.setSelectionRange(caret, caret);
      field.dispatchEvent(new Event('input', { bubbles: true }));
      await settle();
    },
  };
}
