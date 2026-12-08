import * as React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup } from '@testing-library/react';
import { Select } from '../index';

afterEach(() => cleanup());

const groups = [
  { label: 'Short', options: [{ value: '15', label: '15 minutes' }, { value: '30', label: '30 minutes' }] },
  { label: 'Long', options: [{ value: '60', label: '1 hour' }] },
];

describe('React Select.Native', () => {
  it('renders options and optgroups and follows the selection without option `selected` props', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const onValueChange = vi.fn();
    render(
      <Select groups={groups} defaultValue="30" onValueChange={onValueChange} name="duration">
        <Select.Label>Duration</Select.Label>
        <Select.Native data-testid="native" />
      </Select>,
    );
    const select = screen.getByTestId('native') as HTMLSelectElement;
    expect(screen.getByRole('combobox', { name: 'Duration' })).toBe(select);
    expect([...select.querySelectorAll('optgroup')].map((group) => group.label)).toEqual(['Short', 'Long']);
    expect(select.value).toBe('30');

    fireEvent.change(select, { target: { value: '60' } });
    expect(onValueChange).toHaveBeenCalledWith('60');
    expect(select.value).toBe('60');
    expect(error).not.toHaveBeenCalled();
    error.mockRestore();
  });

  it('follows the root value when the app renders its own options', () => {
    render(
      <Select items={[{ value: 'apple', label: 'Apple' }, { value: 'pear', label: 'Pear' }]} value="pear" onValueChange={() => {}}>
        <Select.Native data-testid="native">
          <option value="apple">Apple</option>
          <option value="pear">Pear</option>
        </Select.Native>
      </Select>,
    );
    expect((screen.getByTestId('native') as HTMLSelectElement).value).toBe('pear');
  });

  it('returns to the default selection on form reset', async () => {
    render(
      <form data-testid="form">
        <Select groups={groups} defaultValue="30" name="duration">
          <Select.Native data-testid="native" />
        </Select>
      </form>,
    );
    const form = screen.getByTestId('form') as HTMLFormElement;
    const select = screen.getByTestId('native') as HTMLSelectElement;
    fireEvent.change(select, { target: { value: '15' } });
    expect(select.value).toBe('15');
    form.reset();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(select.value).toBe('30');
    expect(new FormData(form).get('duration')).toBe('30');
  });

  it('keeps an item whose value serializes to an empty string distinct from no selection', () => {
    const onValueChange = vi.fn();
    render(
      <Select items={[{ id: 'none', value: '', label: 'None' }, { value: 'apple', label: 'Apple' }]} defaultValue="apple" onValueChange={onValueChange}>
        <Select.Native data-testid="native" />
      </Select>,
    );
    const select = screen.getByTestId('native') as HTMLSelectElement;
    expect([...select.options].map((option) => option.textContent)).toEqual(['', 'None', 'Apple']);
    select.selectedIndex = 1;
    fireEvent.change(select);
    expect(onValueChange).toHaveBeenCalledWith('none');
    expect(select.selectedOptions[0]?.textContent).toBe('None');
  });

  it('follows options a child component inserts through its own state', async () => {
    let show: (() => void) | undefined;
    function LateOptions() {
      const [shown, setShown] = React.useState(false);
      show = () => setShown(true);
      return shown ? <><option value="apple">Apple</option><option value="pear">Pear</option></> : null;
    }
    render(
      <Select items={[{ value: 'apple', label: 'Apple' }, { value: 'pear', label: 'Pear' }]} defaultValue="pear">
        <Select.Native data-testid="native"><LateOptions /></Select.Native>
      </Select>,
    );
    await act(async () => {
      show?.();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect((screen.getByTestId('native') as HTMLSelectElement).value).toBe('pear');
  });
});
