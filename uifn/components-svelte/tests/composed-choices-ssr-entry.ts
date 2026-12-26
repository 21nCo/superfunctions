import { render } from 'svelte/server';
import ChoicesHarness from './fixtures/ChoicesHarness.svelte';
import TooltipTriggerHarness from './fixtures/TooltipTriggerHarness.svelte';

export const renderChoices = (props: Record<string, unknown>): string => render(ChoicesHarness, { props }).body;
export const renderTooltipTrigger = (props: Record<string, unknown>): string => render(TooltipTriggerHarness, { props }).body;
