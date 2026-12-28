import { render } from 'svelte/server';
import TextValueHarness from '../../svelte/tests/fixtures/TextValueHarness.svelte';
import { Input } from '../src/generated/input/index.js';
import { Textarea } from '../src/generated/textarea/index.js';

const roots = { input: Input.Root, textarea: Textarea.Root };

export function renderTextValueSsr(props: { element: keyof typeof roots }): string {
  return render(TextValueHarness, { props: { ...props, Control: roots[props.element] } as never }).body;
}
