import { render } from 'svelte/server';
import TooltipLayer from '../../src/composed/TooltipLayer.svelte';

export const renderLayer = () => render(TooltipLayer, { props: {} }).body;
