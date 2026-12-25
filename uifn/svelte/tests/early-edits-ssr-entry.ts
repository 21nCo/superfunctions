import { render } from 'svelte/server';
import EarlyEditsHarness from './fixtures/EarlyEditsHarness.svelte';

export function renderEarlyEditsSsr(props: Record<string, unknown>): string {
  return render(EarlyEditsHarness, { props }).body;
}
