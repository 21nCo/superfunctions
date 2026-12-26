import { render } from 'svelte/server';
import { Input, Textarea } from '../lib/index.js';
import TextValueHarness from './fixtures/TextValueHarness.svelte';

const roots = { input: Input.Root, textarea: Textarea.Root };

export function renderTextValueSsr(props: { element: keyof typeof roots }): string {
  return render(TextValueHarness, { props: { ...props, Control: roots[props.element] } as never }).body;
}
