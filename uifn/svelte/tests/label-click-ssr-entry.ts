import { render } from 'svelte/server';
import LabelClickHarness from './fixtures/LabelClickHarness.svelte';

export function renderLabelClickSsr(props: Record<string, unknown>): string {
  return render(LabelClickHarness, { props }).body;
}
