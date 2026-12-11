import { render } from 'svelte/server';
import FieldControlHarness from './fixtures/FieldControlHarness.svelte';

export function renderFieldControlSsr(props: Record<string, unknown>): string {
  return render(FieldControlHarness, { props }).body;
}
