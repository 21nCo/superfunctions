import { render } from 'svelte/server';
import InputDefaultHarness from './fixtures/InputDefaultHarness.svelte';

export function renderInputDefaultSsr(props: Record<string, unknown>): string {
  return render(InputDefaultHarness, { props }).body;
}
