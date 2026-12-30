// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/svelte';
import { tick } from 'svelte';
import SelectHarness from './fixtures/SelectHarness.svelte';
import ComboboxHarness from './fixtures/ComboboxHarness.svelte';
import MenuDisablingHarness from './fixtures/MenuDisablingHarness.svelte';
import MenuHarness from './fixtures/MenuHarness.svelte';
import DialogHarness from './fixtures/DialogHarness.svelte';
import TabsHarness from './fixtures/TabsHarness.svelte';
import TooltipHarness from './fixtures/TooltipHarness.svelte';
import FormHarness from './fixtures/FormHarness.svelte';
import InputResetHarness from './fixtures/InputResetHarness.svelte';
import TabsLoadHarness from './fixtures/TabsLoadHarness.svelte';
import TabsEditHarness from './fixtures/TabsEditHarness.svelte';
import IconDialogHarness from './fixtures/IconDialogHarness.svelte';
import TabsSwapHarness from './fixtures/TabsSwapHarness.svelte';
import UnsetBindingsHarness from './fixtures/UnsetBindingsHarness.svelte';
import ComboboxValueHarness from './fixtures/ComboboxValueHarness.svelte';

afterEach(() => cleanup());

async function settle(): Promise<void> {
  for (let index = 0; index < 4; index += 1) {
    await tick();
    await Promise.resolve();
  }
}

function bound(): string {
  return screen.getByTestId('bound').textContent ?? '';
}

function visibleOptions(): string[] {
  return screen.queryAllByRole('option').filter((option) => !option.hidden).map((option) => option.textContent?.trim() ?? '');
}

async function key(target: Element, name: string): Promise<void> {
  await fireEvent.keyDown(target, { key: name });
  await settle();
}

describe('composed Select', () => {
  it('shows the placeholder, then commits a clicked item to the bound value', async () => {
    const onValueChange = vi.fn();
    render(SelectHarness, { onValueChange });
    await settle();
    const trigger = screen.getByRole('combobox', { name: 'Role' });
    expect(trigger.textContent?.trim()).toBe('Choose a role');
    await fireEvent.click(trigger);
    await settle();
    await fireEvent.click(screen.getByRole('option', { name: 'Editor' }));
    await settle();
    expect(bound()).toBe('editor');
    expect(onValueChange).toHaveBeenLastCalledWith('editor');
    expect(trigger.textContent?.trim()).toBe('Editor');
  });

  it('follows a bound value set by the app', async () => {
    render(SelectHarness, {});
    await settle();
    await fireEvent.click(screen.getByTestId('reset'));
    await settle();
    expect(screen.getByRole('combobox', { name: 'Role' }).textContent?.trim()).toBe('Auditor');
  });

  it('selects with the keyboard', async () => {
    render(SelectHarness, {});
    await settle();
    const trigger = screen.getByRole('combobox', { name: 'Role' });
    trigger.focus();
    await key(trigger, 'ArrowDown');
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    const highlighted = () => document.querySelector('[role="option"][tabindex="0"]');
    expect(highlighted()?.textContent?.trim()).toBe('Auditor');
    await key(trigger, 'ArrowDown');
    expect(highlighted()?.textContent?.trim()).toBe('Editor');
    expect(bound()).toBe('none');
    await key(trigger, 'Enter');
    expect(bound()).toBe('editor');
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
  });

  it('groups items under labelled groups in first-appearance order and skips disabled items', async () => {
    render(SelectHarness, {});
    await settle();
    await fireEvent.click(screen.getByRole('combobox', { name: 'Role' }));
    await settle();
    const groups = screen.getAllByRole('group');
    expect(groups.map((group) => group.getAttribute('aria-label'))).toEqual(['Read', 'Write']);
    expect(groups.map((group) => [...group.querySelectorAll('[role="option"]')].map((option) => option.textContent?.trim()))).toEqual([
      ['Viewer', 'Auditor'],
      ['Editor', 'Owner'],
    ]);
    const owner = screen.getByRole('option', { name: 'Owner' });
    expect(owner.getAttribute('aria-disabled')).toBe('true');
    await fireEvent.click(owner);
    await settle();
    expect(bound()).toBe('none');
  });

  it('renders items through the item snippet and forwards recipe props to every part', async () => {
    render(SelectHarness, { custom: true });
    await settle();
    await fireEvent.click(screen.getByRole('combobox', { name: 'Role' }));
    await settle();
    expect(screen.getAllByTestId('custom-item').map((node) => node.textContent)).toEqual(['Viewer!', 'Auditor!', 'Editor!', 'Owner!']);
    for (const part of document.querySelectorAll('[data-uifn-component="select"]')) {
      expect(part.getAttribute('data-uifn-size'), part.getAttribute('data-uifn-part') ?? '').toBe('sm');
    }
  });
});

describe('composed Combobox', () => {
  it('filters with the default matcher and binds the chosen value', async () => {
    render(ComboboxHarness, {});
    await settle();
    const input = screen.getByRole('combobox', { name: 'Teammate' }) as HTMLInputElement;
    input.value = 'hop';
    await fireEvent.input(input);
    await settle();
    expect(visibleOptions()).toEqual(['Grace Hopper']);
    await fireEvent.click(screen.getByRole('option', { name: 'Grace Hopper' }));
    await settle();
    expect(bound()).toBe('grace');
  });

  it('uses a custom filter', async () => {
    render(ComboboxHarness, { useFilter: true });
    await settle();
    const input = screen.getByRole('combobox', { name: 'Teammate' }) as HTMLInputElement;
    // The default matcher would keep "Alan Turing" for "ing"; the custom one matches word starts only.
    input.value = 'ing';
    await fireEvent.input(input);
    await settle();
    expect(visibleOptions()).toEqual([]);
    expect(document.querySelector<HTMLElement>('[data-uifn-part="empty"]')?.hidden).toBe(false);
    input.value = 'tu';
    await fireEvent.input(input);
    await settle();
    expect(visibleOptions()).toEqual(['Alan Turing']);
  });

  it('does not choose a disabled item', async () => {
    render(ComboboxHarness, {});
    await settle();
    await fireEvent.click(screen.getByRole('button', { name: 'Show options' }));
    await settle();
    await fireEvent.click(screen.getByRole('option', { name: 'Alan Turing' }));
    await settle();
    expect(bound()).toBe('none');
  });
});

describe('composed Menu', () => {
  it.each([
    { custom: false },
    { custom: true },
    { custom: true, labelMode: 'image' },
    { custom: true, labelMode: 'css-hidden' },
    { custom: true, labelMode: 'reference' },
  ] as const)('names a menu portaled into a shadow root (%j)', async (props) => {
    const host = document.body.appendChild(document.createElement('div'));
    const container = host.attachShadow({ mode: 'open' });
    const { unmount } = render(MenuHarness, { container, ...props });
    try {
      await settle();
      await fireEvent.click(screen.getByRole('button', { name: 'Actions' }));
      await settle();
      expect(within(container as unknown as HTMLElement).getByRole('menu', { name: 'Actions' })).toBeTruthy();
      if ('labelMode' in props && props.labelMode === 'reference') {
        screen.getByText('Actions').textContent = 'More actions';
        await settle();
        expect(within(container as unknown as HTMLElement).getByRole('menu', { name: 'More actions' })).toBeTruthy();
      }
    } finally {
      unmount();
      host.remove();
    }
  });

  it('calls onSelect for a clicked item and closes', async () => {
    const onSelect = vi.fn();
    render(MenuHarness, { onSelect });
    await settle();
    const trigger = screen.getByRole('button', { name: 'Actions' });
    await fireEvent.click(trigger);
    await settle();
    expect(screen.getByRole('menuitem', { name: /Rename/ }).querySelector('kbd')?.textContent).toBe('F2');
    await fireEvent.click(screen.getByRole('menuitem', { name: 'Duplicate' }));
    await settle();
    expect(onSelect).toHaveBeenCalledWith('duplicate');
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
  });

  it('calls onSelect for the highlighted item on Enter and never for a disabled item', async () => {
    const onSelect = vi.fn();
    render(MenuHarness, { onSelect });
    await settle();
    await fireEvent.click(screen.getByRole('button', { name: 'Actions' }));
    await settle();
    const menu = screen.getByRole('menu');
    await fireEvent.pointerMove(screen.getByRole('menuitem', { name: 'Archive' }));
    await settle();
    await fireEvent.click(screen.getByRole('menuitem', { name: 'Archive' }));
    await settle();
    expect(onSelect).not.toHaveBeenCalled();
    await fireEvent.focus(screen.getByRole('menuitem', { name: 'Delete' }));
    await settle();
    await key(menu, 'Enter');
    expect(onSelect).toHaveBeenCalledWith('delete');
    expect(onSelect).toHaveBeenCalledTimes(1);
  });

  it('does not call onSelect for an activation the app cancelled', async () => {
    const onSelect = vi.fn();
    render(MenuHarness, { onSelect });
    await settle();
    await fireEvent.click(screen.getByRole('button', { name: 'Actions' }));
    await settle();
    const cancel = (event: Event) => event.preventDefault();
    document.addEventListener('click', cancel, true);
    document.addEventListener('keydown', cancel, true);
    try {
      await fireEvent.click(screen.getByRole('menuitem', { name: 'Duplicate' }));
      await key(screen.getByRole('menu'), 'Enter');
    } finally {
      document.removeEventListener('click', cancel, true);
      document.removeEventListener('keydown', cancel, true);
    }
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('does not call onSelect for an item the app disables in the same click', async () => {
    const onSelect = vi.fn();
    render(MenuDisablingHarness, { onSelect });
    await settle();
    await fireEvent.click(screen.getByRole('button', { name: 'Actions' }));
    await settle();
    await fireEvent.click(screen.getByText('Rename'));
    await settle();
    expect(onSelect).not.toHaveBeenCalled();
    expect(screen.getByText('Rename').closest('[role=menuitem]')?.getAttribute('aria-disabled')).toBe('true');
  });

  it('labels groups and separates sections', async () => {
    render(MenuHarness, {});
    await settle();
    await fireEvent.click(screen.getByRole('button', { name: 'Actions' }));
    await settle();
    expect(screen.getAllByRole('group').map((group) => group.textContent?.replace(/\s+/g, ' ').trim())).toEqual([
      'Copy Duplicate Archive',
      'Danger Delete',
    ]);
    expect(screen.getAllByRole('group').map((group) => group.getAttribute('aria-labelledby') && document.getElementById(group.getAttribute('aria-labelledby')!)?.textContent?.trim())).toEqual(['Copy', 'Danger']);
    expect(screen.getAllByRole('separator')).toHaveLength(2);
  });
});

describe('composed Dialog', () => {
  it('opens from its trigger, names itself and returns focus to the trigger on close', async () => {
    render(DialogHarness, {});
    await settle();
    const trigger = screen.getByRole('button', { name: 'Edit' });
    trigger.focus();
    await fireEvent.click(trigger);
    await settle();
    const dialog = screen.getByRole('dialog', { name: 'Edit profile' });
    expect(screen.getByTestId('open').textContent).toBe('open');
    expect(dialog.textContent).toContain('Update your details.');
    expect(dialog.textContent).toContain('Body text');
    await vi.waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));
    await fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    await settle();
    expect(screen.getByTestId('open').textContent).toBe('closed');
    expect(document.activeElement).toBe(trigger);
  });

  it('follows a bound open value', async () => {
    render(DialogHarness, { open: true });
    await settle();
    expect(screen.getByRole('dialog', { name: 'Edit profile' })).toBeTruthy();
    await fireEvent.click(screen.getByTestId('save'));
    await settle();
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

describe('composed Tabs', () => {
  it('selects the first enabled tab, switches on click and binds the value', async () => {
    render(TabsHarness, {});
    await settle();
    expect(screen.getByRole('tablist', { name: 'Workspace' })).toBeTruthy();
    expect(screen.getByRole('tab', { name: 'Overview' }).getAttribute('aria-selected')).toBe('true');
    expect(screen.getByRole('tabpanel').textContent).toContain('Overview panel');
    await fireEvent.click(screen.getByRole('tab', { name: 'Usage' }));
    await settle();
    expect(bound()).toBe('usage');
    expect(screen.getByRole('tabpanel').textContent).toContain('Usage panel');
  });

  it('renders tabs as plain buttons so switching inside a form never submits it', async () => {
    render(TabsHarness, {});
    await settle();
    expect(screen.getAllByRole('tab').map((tab) => tab.getAttribute('type'))).toEqual(screen.getAllByRole('tab').map(() => 'button'));
  });

  it('moves with arrow keys past a disabled tab', async () => {
    render(TabsHarness, { value: 'usage' });
    await settle();
    const usage = screen.getByRole('tab', { name: 'Usage' });
    usage.focus();
    const billing = screen.getByRole('tab', { name: 'Billing' });
    expect(billing.getAttribute('aria-disabled')).toBe('true');
    await key(usage, 'ArrowRight');
    expect(bound()).toBe('overview');
  });
});

describe('composed Tooltip', () => {
  it.each([false, true])('describes the trigger in its own root after portalling (custom: %s)', async (custom) => {
    const host = document.body.appendChild(document.createElement('div'));
    const container = host.attachShadow({ mode: 'open' });
    const description = 'test-copy-target test-copy-format';
    const props = { custom, description, container };
    const { unmount, rerender } = render(TooltipHarness, { ...props, open: true });
    try {
      await settle();
      const trigger = screen.getByRole('button', { name: 'Copy link' });
      expect(trigger.hasAttribute('data-testid')).toBe(custom);
      const id = container.querySelector('[role="tooltip"]')!.id;
      expect(trigger.getAttribute('aria-describedby')).toBe(`${description} ${id}`);
      expect(screen.getByRole('button', { description: 'Project link Plain text Copy project link' })).toBe(trigger);
      await rerender({ ...props, open: true, text: 'Copy team link' });
      await settle();
      expect(screen.getByRole('button', { description: 'Project link Plain text Copy team link' })).toBe(trigger);
      await rerender({ ...props, open: false });
      await settle();
      expect(trigger.getAttribute('aria-describedby')).toBe(description);
      expect(document.getElementById(id)).toBeNull();
    } finally {
      unmount();
      host.remove();
    }
  });

  it('describes its trigger with the tooltip content when open', async () => {
    render(TooltipHarness, { open: true });
    await settle();
    const trigger = screen.getByRole('button', { name: 'Copy link' });
    const tooltip = screen.getByRole('tooltip');
    expect(tooltip.textContent).toContain('Copy project link');
    expect(trigger.getAttribute('aria-describedby')).toBe(tooltip.id);
    expect(tooltip.querySelector('[data-uifn-part="arrow"]')).not.toBeNull();
  });

  it('opens on keyboard focus and binds open', async () => {
    render(TooltipHarness, {});
    await settle();
    expect(screen.getByTestId('open').textContent).toBe('closed');
    await fireEvent.focus(screen.getByRole('button', { name: 'Copy link' }));
    await settle();
    expect(screen.getByTestId('open').textContent).toBe('open');
  });
});

describe('composed form controls', () => {
  function submitted(): Record<string, string[]> {
    const data = new FormData(screen.getByTestId('form') as HTMLFormElement);
    return { role: data.getAll('role').map(String), person: data.getAll('person').map(String) };
  }

  it('submits the chosen values under their names', async () => {
    render(FormHarness, {});
    await settle();
    expect(submitted()).toEqual({ role: [''], person: [''] });
    await fireEvent.click(screen.getByRole('combobox', { name: 'Role' }));
    await settle();
    await fireEvent.click(screen.getByRole('option', { name: 'Owner' }));
    await settle();
    await fireEvent.click(screen.getByRole('button', { name: 'Show options' }));
    await settle();
    await fireEvent.click(screen.getByRole('option', { name: 'Grace Hopper' }));
    await settle();
    expect(submitted()).toEqual({ role: ['owner'], person: ['grace'] });
  });

  it('names each listbox after its aria-label when there is no visible label', async () => {
    render(FormHarness, {});
    await settle();
    expect(screen.getAllByRole('listbox', { hidden: true }).map((listbox) => listbox.getAttribute('aria-label'))).toEqual(['Role', 'Person']);
  });

  it('starts a non-nullable control on its first enabled item in the binding, the trigger and the form', async () => {
    render(FormHarness, { nullable: false });
    await settle();
    expect(screen.getByTestId('role').textContent).toBe('editor');
    expect(screen.getByTestId('person').textContent).toBe('ada');
    expect(screen.getByRole('combobox', { name: 'Role' }).textContent?.trim()).toBe('Editor');
    expect((screen.getByRole('combobox', { name: 'Person' }) as HTMLInputElement).value).toBe('Ada Lovelace');
    expect(submitted()).toEqual({ role: ['editor'], person: ['ada'] });
  });

  it('keeps a group whose name looks like an internal key apart from the ungrouped items', async () => {
    render(FormHarness, {});
    await settle();
    await fireEvent.click(screen.getByRole('combobox', { name: 'Role' }));
    await settle();
    const group = screen.getByRole('group', { name: 'ungrouped-0' });
    expect(group.textContent).toContain('Owner');
    expect(group.contains(screen.getByRole('option', { name: 'Editor' }))).toBe(false);
  });
});

describe('composed Combobox input binding', () => {
  function field(): HTMLInputElement {
    return screen.getByRole('combobox', { name: 'Person' }) as HTMLInputElement;
  }

  it('shows the label of an initial value', async () => {
    render(ComboboxValueHarness, { initial: 'grace' });
    await settle();
    expect(field().value).toBe('Grace Hopper');
  });

  it('shows the label of a value the app sets and clears it with the value', async () => {
    render(ComboboxValueHarness, {});
    await settle();
    expect(field().value).toBe('');
    await fireEvent.click(screen.getByTestId('pick-grace'));
    await settle();
    expect(bound()).toBe('grace');
    expect(field().value).toBe('Grace Hopper');
    await fireEvent.click(screen.getByTestId('clear'));
    await settle();
    expect(field().value).toBe('');
  });

  it('shows the label once the items for a preset value load', async () => {
    render(ComboboxValueHarness, { initial: 'grace', loaded: 'none' });
    await settle();
    expect(field().value).toBe('');
    await fireEvent.click(screen.getByTestId('load'));
    await settle();
    expect(bound()).toBe('grace');
    expect(field().value).toBe('Grace Hopper');
  });

  it('keeps empty text the app set when the items for a preset value load', async () => {
    render(ComboboxValueHarness, { initial: 'grace', initialText: '', loaded: 'none' });
    await settle();
    await fireEvent.click(screen.getByTestId('load'));
    await settle();
    expect(field().value).toBe('');
  });

  it('drops the old label when the app picks an item that has not loaded, then shows the new one', async () => {
    render(ComboboxValueHarness, { initial: 'ada', loaded: 'ada' });
    await settle();
    expect(field().value).toBe('Ada Lovelace');
    await fireEvent.click(screen.getByTestId('pick-grace'));
    await settle();
    expect(field().value).toBe('');
    await fireEvent.click(screen.getByTestId('load'));
    await settle();
    expect(field().value).toBe('Grace Hopper');
  });

  it('follows a renamed item the user chose', async () => {
    render(ComboboxValueHarness, {});
    await settle();
    await fireEvent.click(screen.getByRole('button', { name: 'Show options' }));
    await settle();
    await fireEvent.click(screen.getByRole('option', { name: 'Grace Hopper' }));
    await settle();
    await fireEvent.click(screen.getByTestId('rename'));
    await settle();
    expect(field().value).toBe('Rear Admiral Hopper');
  });

  it('follows a renamed chosen item and clears its new label with the value', async () => {
    render(ComboboxValueHarness, { initial: 'grace' });
    await settle();
    await fireEvent.click(screen.getByTestId('rename'));
    await settle();
    expect(field().value).toBe('Rear Admiral Hopper');
    await fireEvent.click(screen.getByTestId('clear'));
    await settle();
    expect(field().value).toBe('');
  });

  it('keeps typed text when the chosen item is renamed', async () => {
    render(ComboboxValueHarness, { initial: 'grace' });
    await settle();
    field().value = 'gra';
    await fireEvent.input(field());
    await settle();
    await fireEvent.click(screen.getByTestId('rename'));
    await settle();
    expect(field().value).toBe('gra');
  });

  it('keeps text the app sets together with a new value', async () => {
    render(ComboboxValueHarness, {});
    await settle();
    await fireEvent.click(screen.getByTestId('pick-with-text'));
    await settle();
    expect(bound()).toBe('ada');
    expect(field().value).toBe('Countess');
  });

  it('shows the label of a chosen item and keeps typed text', async () => {
    render(ComboboxValueHarness, {});
    await settle();
    field().value = 'gra';
    await fireEvent.input(field());
    await settle();
    expect(field().value).toBe('gra');
    await fireEvent.click(screen.getByRole('option', { name: 'Grace Hopper' }));
    await settle();
    expect(bound()).toBe('grace');
    expect(field().value).toBe('Grace Hopper');
  });

  it('clears the input when the bound text is cleared', async () => {
    render(InputResetHarness, {});
    await settle();
    const input = screen.getByRole('combobox', { name: 'Person' }) as HTMLInputElement;
    expect(input.value).toBe('Ada');
    await fireEvent.click(screen.getByTestId('clear'));
    await settle();
    expect(input.value).toBe('');
  });
});

describe('composed Tabs with changing tabs', () => {
  it('selects the first enabled tab once tabs load', async () => {
    render(TabsLoadHarness, {});
    await settle();
    await fireEvent.click(screen.getByTestId('load'));
    await settle();
    expect(screen.getByRole('tab', { name: 'One' }).getAttribute('aria-selected')).toBe('true');
    expect(screen.getByRole('tabpanel').textContent).toContain('One panel');
  });

  it('selects no tab when every tab is disabled', async () => {
    render(TabsLoadHarness, { allDisabled: true });
    await settle();
    await fireEvent.click(screen.getByTestId('load'));
    await settle();
    expect(screen.getAllByRole('tab').map((tab) => tab.getAttribute('aria-selected'))).toEqual(['false', 'false']);
  });
});

describe('composed Tabs updates in place', () => {
  it('keeps panel state and focus when a tab is added, and binds the default tab', async () => {
    render(TabsEditHarness, {});
    await settle();
    expect(screen.getByTestId('bound').textContent).toBe('one');
    const notes = screen.getByRole('textbox', { name: 'One notes' }) as HTMLInputElement;
    notes.value = 'draft';
    notes.focus();
    await fireEvent.click(screen.getByTestId('add'));
    await settle();
    expect(document.activeElement).toBe(notes);
    expect(screen.getByRole('textbox', { name: 'One notes' })).toBe(notes);
    expect(notes.value).toBe('draft');
    expect(screen.getAllByRole('tab').map((tab) => tab.textContent?.trim())).toEqual(['One', 'Two', 'Three']);
  });

  it('selects a tab that becomes enabled after the app picked it', async () => {
    render(TabsEditHarness, {});
    await settle();
    await fireEvent.click(screen.getByTestId('enable'));
    await settle();
    await fireEvent.click(screen.getByTestId('pick-two'));
    await settle();
    expect(screen.getByRole('tab', { name: 'Two' }).getAttribute('aria-selected')).toBe('true');
  });
});

describe('composed Dialog trigger', () => {
  it('names an icon-only trigger', async () => {
    render(IconDialogHarness, {});
    await settle();
    expect(screen.getByRole('button', { name: 'Open settings' })).toBeTruthy();
  });
});

describe('composed Tabs with a new selection and new tabs together', () => {
  it('keeps the app-chosen tab when it arrives with the tabs', async () => {
    render(TabsSwapHarness, {});
    await settle();
    await fireEvent.click(screen.getByTestId('swap'));
    await settle();
    expect(screen.getByTestId('bound').textContent).toBe('c');
    expect(screen.getByRole('tab', { name: 'C' }).getAttribute('aria-selected')).toBe('true');
  });

  it('clears the selection for an empty value', async () => {
    render(TabsSwapHarness, {});
    await settle();
    await fireEvent.click(screen.getByTestId('clear'));
    await settle();
    expect(screen.getAllByRole('tab').map((tab) => tab.getAttribute('aria-selected'))).toEqual(['false', 'false']);
  });
});

describe('composed components with unset bindings', () => {
  it('mount with undefined bound values and keep Tabs following the default after its tabs empty', async () => {
    render(UnsetBindingsHarness, {});
    await settle();
    expect(screen.getByRole('combobox', { name: 'Unset select' }).getAttribute('aria-expanded')).toBe('false');
    expect(screen.getByTestId('tab').textContent).toBe('one');
    await fireEvent.click(screen.getByTestId('empty'));
    await settle();
    await fireEvent.click(screen.getByTestId('reload'));
    await settle();
    await settle();
    expect(screen.getByTestId('tab').textContent).toBe('two');
    expect(screen.getByRole('tab', { name: 'Two' }).getAttribute('aria-selected')).toBe('true');
  });

  it('names the menu popup after its trigger', async () => {
    render(UnsetBindingsHarness, {});
    await settle();
    await fireEvent.click(screen.getByRole('button', { name: 'Unset menu' }));
    await settle();
    expect(screen.getByRole('menu', { name: 'Unset menu' })).toBeTruthy();
    await fireEvent.click(screen.getByRole('button', { name: 'Snippet menu' }));
    await settle();
    expect(screen.getByRole('menu', { name: 'Snippet menu' })).toBeTruthy();
  });

  it('deselects a selected tab once it is disabled', async () => {
    render(UnsetBindingsHarness, {});
    await settle();
    await fireEvent.click(screen.getByTestId('disable'));
    await settle();
    await settle();
    expect(screen.getByRole('tab', { name: 'One' }).getAttribute('aria-selected')).toBe('false');
    expect(screen.queryByRole('tabpanel')).toBeNull();
  });
});
