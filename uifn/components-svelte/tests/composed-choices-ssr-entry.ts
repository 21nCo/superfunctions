import { render } from 'svelte/server';
import ChoicesHarness from './fixtures/ChoicesHarness.svelte';
import ChoicesStartHarness from './fixtures/ChoicesStartHarness.svelte';
import TooltipTriggerHarness from './fixtures/TooltipTriggerHarness.svelte';

export const renderChoices = (props: Record<string, unknown>): string => render(ChoicesHarness, { props }).body;
export const renderTooltipTrigger = ({ idPrefix, ...props }: Record<string, unknown>): string => render(TooltipTriggerHarness, { props, idPrefix: idPrefix as string | undefined }).body;
export const renderChoicesStart = (props: Record<string, unknown>): string => render(ChoicesStartHarness, { props }).body;
