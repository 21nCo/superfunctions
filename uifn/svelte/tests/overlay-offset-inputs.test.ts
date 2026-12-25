import { describe, expect, it } from 'vitest';
import { HoverCardDefinition } from '../lib/generated/hover-card/definition';
import { PopoverDefinition } from '../lib/generated/popover/definition';
import { TooltipDefinition } from '../lib/generated/tooltip/definition';

describe.each([
  ['Popover', PopoverDefinition],
  ['HoverCard', HoverCardDefinition],
  ['Tooltip', TooltipDefinition],
] as const)('Svelte %s offset inputs', (_name, definition) => {
  it('accepts sideOffset, alignOffset and collisionPadding as root inputs', () => {
    expect(definition.inputNames).toEqual(expect.arrayContaining(['sideOffset', 'alignOffset', 'collisionPadding']));
  });
});
