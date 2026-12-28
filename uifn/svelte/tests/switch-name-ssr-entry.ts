import { render } from 'svelte/server';
import SwitchNameHarness from './fixtures/SwitchNameHarness.svelte';

export function renderSwitchNameSsr(props: Record<string, unknown>): string {
  return render(SwitchNameHarness, { props }).body;
}
