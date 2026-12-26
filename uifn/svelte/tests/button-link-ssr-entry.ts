import { render } from 'svelte/server';
import ButtonLinkHarness from './fixtures/ButtonLinkHarness.svelte';

export function renderButtonLinkSsr(props: Record<string, unknown>): string {
  return render(ButtonLinkHarness, { props }).body;
}
