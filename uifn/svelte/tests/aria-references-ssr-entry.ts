import { render } from 'svelte/server';
import AriaReferencesHarness from './fixtures/AriaReferencesHarness.svelte';

export function renderAriaReferencesSsr(props: Record<string, unknown>): string {
  return render(AriaReferencesHarness, { props }).body;
}
