import { describe, expect, it } from 'vitest';
import { HoverCardDefinition } from '../generated/hover-card.js';
import { PopoverDefinition } from '../generated/popover.js';
import { TooltipDefinition } from '../generated/tooltip.js';

describe.each([
  ['Popover', PopoverDefinition],
  ['HoverCard', HoverCardDefinition],
  ['Tooltip', TooltipDefinition],
] as const)('Solid %s offset inputs', (_name, definition) => {
  it('accepts sideOffset, alignOffset and collisionPadding as root inputs', () => {
    expect(definition.inputNames).toEqual(expect.arrayContaining(['sideOffset', 'alignOffset', 'collisionPadding']));
  });
});
