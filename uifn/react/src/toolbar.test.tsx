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

  it('refreshes the Tab stop when configured controls mount and the owning part changes', () => {
    const items = [{ id: 'help' }];
    const { container, rerender } = render(<Toolbar items={items} />);
    const link = <ToolbarLink href="#help" value="help">Help link</ToolbarLink>;
    rerender(<Toolbar items={items}><ToolbarButton value="help">Help button</ToolbarButton>{link}</Toolbar>);
    expect(Array.from(container.querySelectorAll('[tabindex="0"]'))).toEqual([screen.getByRole('button', { name: 'Help button' })]);

    rerender(<Toolbar items={items}>{link}</Toolbar>);
    expect(Array.from(container.querySelectorAll('[tabindex="0"]'))).toEqual([screen.getByRole('link', { name: 'Help link' })]);
  });

  it('moves keyboard focus to an enabled link that shares the disabled button value', () => {
    const { container } = render(
      <Toolbar items={[{ id: 'first' }, { id: 'help' }]}>
        <ToolbarButton value="first">First</ToolbarButton>
        <ToolbarButton disabled value="help">Unavailable</ToolbarButton>
        <ToolbarLink href="#help" value="help">Help link</ToolbarLink>
      </Toolbar>,
    );
    const first = screen.getByRole('button', { name: 'First' });
    const link = screen.getByRole('link', { name: 'Help link' });
    first.focus();
    fireEvent.keyDown(first, { key: 'ArrowRight' });
    expect(link).toHaveFocus();
    expect(Array.from(container.querySelectorAll('[tabindex="0"]'))).toEqual([link]);
  });
});
