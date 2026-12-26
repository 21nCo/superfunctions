import * as React from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ReactPrimitiveDefinition } from '../internal/compound';
import { HoverCard, Popover, Tooltip } from '../index';

type RootProps = { readonly definition: ReactPrimitiveDefinition };

// The generated definitions are not exported, so record the one each Root renders with.
const rendered = vi.hoisted(() => ({ inputNames: new Map<string, readonly string[] | undefined>() }));

vi.mock('../internal/compound', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../internal/compound')>();
  const ActualRoot = actual.ReactPrimitiveRoot as unknown as (props: RootProps) => React.ReactElement;
  return {
    ...actual,
    ReactPrimitiveRoot: (props: RootProps) => {
      rendered.inputNames.set(props.definition.name, props.definition.inputNames);
      return ActualRoot(props);
    },
  };
});

afterEach(() => {
  cleanup();
  rendered.inputNames.clear();
});

const offsets = { sideOffset: 12, alignOffset: 2, collisionPadding: 4 };

describe.each([
  ['Popover', Popover],
  ['HoverCard', HoverCard],
  ['Tooltip', Tooltip],
] as const)('React %s offset inputs', (name, Primitive) => {
  it('accepts sideOffset, alignOffset and collisionPadding as inputs instead of forwarding them to the DOM', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const Root = (Primitive as unknown as { Root: React.ComponentType<Record<string, unknown>> }).Root;
    render(<Root data-testid="root" accessibleName="Details" {...offsets} />);

    // Undeclared props also reach the controller, so only the declaration shows that these are accepted inputs.
    expect(rendered.inputNames.get(name)).toEqual(expect.arrayContaining(Object.keys(offsets)));
    const root = screen.getByTestId('root');
    for (const input of Object.keys(offsets)) expect(root.hasAttribute(input.toLowerCase())).toBe(false);
    expect(error).not.toHaveBeenCalled();
    error.mockRestore();
  });
});
