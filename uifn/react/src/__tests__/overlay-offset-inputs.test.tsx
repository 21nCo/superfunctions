import * as React from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HoverCard, Popover, Tooltip } from '../index';

afterEach(() => cleanup());

const offsets = { sideOffset: 12, alignOffset: 2, collisionPadding: 4 };

describe.each([
  ['Popover', Popover],
  ['HoverCard', HoverCard],
  ['Tooltip', Tooltip],
] as const)('React %s offset inputs', (_name, Primitive) => {
  it('accepts sideOffset, alignOffset and collisionPadding as inputs instead of forwarding them to the DOM', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const Root = (Primitive as unknown as { Root: React.ComponentType<Record<string, unknown>> }).Root;
    render(<Root data-testid="root" accessibleName="Details" {...offsets} />);

    const root = screen.getByTestId('root');
    for (const name of Object.keys(offsets)) expect(root.hasAttribute(name.toLowerCase())).toBe(false);
    expect(error).not.toHaveBeenCalled();
    error.mockRestore();
  });
});
