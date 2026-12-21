import { describe, it, expect } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import React from 'react';
import { Toolbar, ToolbarButton, ToolbarLink } from './toolbar';

describe('Toolbar', () => {
  it('renders correctly', () => {
    render(
      <Toolbar>
        <ToolbarButton value="cut">Cut</ToolbarButton>
        <ToolbarButton value="copy">Copy</ToolbarButton>
        <ToolbarButton value="paste">Paste</ToolbarButton>
      </Toolbar>
    );

    expect(screen.getByRole('toolbar')).toBeVisible();
    expect(screen.getByText('Cut')).toBeVisible();
  });

  it.each([true, false])('gives mixed and link-only toolbars one Tab stop (button: %s)', (withButton) => {
    const { container } = render(
      <Toolbar items={[{ id: 'first' }, { id: 'next' }]}>
        {withButton
          ? <ToolbarButton value="first">First</ToolbarButton>
          : <ToolbarLink href="#first" value="first">First</ToolbarLink>}
        <ToolbarLink href="#next" value="next">Next</ToolbarLink>
      </Toolbar>,
    );
    const first = screen.getByText('First');
    const next = screen.getByRole('link', { name: 'Next' });
    expect(Array.from(container.querySelectorAll('[tabindex="0"]'))).toEqual([first]);
    first.focus();
    fireEvent.keyDown(first, { key: 'ArrowRight' });
    expect(next).toHaveFocus();
    expect(Array.from(container.querySelectorAll('[tabindex="0"]'))).toEqual([next]);
  });
});
