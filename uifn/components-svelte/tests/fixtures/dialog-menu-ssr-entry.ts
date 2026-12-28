import { render } from 'svelte/server';
import DialogMenuHarness from './DialogMenuHarness.svelte';

export const renderDialogMenu = (props: Record<string, unknown>) => render(DialogMenuHarness, { props }).body;
