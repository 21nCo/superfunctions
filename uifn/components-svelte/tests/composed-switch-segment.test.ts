// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import { settle } from '../../svelte/tests/typing-support';
import Switch from '../src/composed/Switch.svelte';
import SegmentGroup from '../src/composed/SegmentGroup.svelte';
import Harness from './fixtures/SwitchSegmentHarness.svelte';

afterEach(() => cleanup());

const form = () => screen.getByTestId<HTMLFormElement>('form');
const sent = () => [...new FormData(form())];
const app = () => JSON.parse(screen.getByTestId('app').textContent!);
const radio = (name: string) => screen.getByRole('radio', { name });

describe('composed Switch and SegmentGroup', () => {
  it.each([false, true])('bind, submit and reset once with their form (external: %s)', async (external) => {
    const onChecked = vi.fn();
    const onChoice = vi.fn();
    render(Harness, { external, onChecked, onChoice });
    await settle();
    const defaults = [['alerts', 'yes'], ['period', 'month']];
    expect(sent()).toEqual(defaults);
    expect(app()).toEqual([true, 'month']);
    expect(screen.getByRole('switch', { name: 'Alerts' }).getAttribute('aria-required')).toBe('true');
    expect(screen.getByRole('radiogroup', { name: 'Period' }).getAttribute('aria-required')).toBe('true');

    await fireEvent.click(screen.getByText('Alerts'));
    await fireEvent.click(radio('Day'));
    await settle();
    expect(sent()).toEqual([['period', 'day']]);
    expect(app()).toEqual([false, 'day']);
    expect(radio('Day').tabIndex).toBe(0);
    form().reset();
    await settle();
    expect(sent()).toEqual(defaults);
    expect(app()).toEqual([true, 'month']);
    expect(onChecked.mock.calls).toEqual([[false], [true]]);
    expect(onChoice.mock.calls).toEqual([['day'], ['month']]);
    expect(radio('Month').tabIndex).toBe(0);
  });

  it('resets a nested SegmentGroup only when its explicitly associated form completes reset', async () => {
    const onChoice = vi.fn();
    render(Harness, { external: 'nested', onChoice });
    await settle();
    await fireEvent.click(radio('Day'));

    screen.getByTestId<HTMLFormElement>('enclosing').reset();
    await settle();
    expect(app()[1]).toBe('day');

    form().addEventListener('reset', (event) => event.preventDefault(), { once: true });
    form().reset();
    await settle();
    expect(app()[1]).toBe('day');

    form().reset();
    await settle();
    expect(sent()).toContainEqual(['period', 'month']);
    expect(onChoice.mock.calls).toEqual([['day'], ['month']]);
  });

  it('names the rich switch, hidden group label and icon buttons and skips disabled choices', async () => {
    render(Harness, { rich: true });
    await settle();
    expect(screen.getByRole('switch', { name: 'Email alerts' })).toBeTruthy();
    expect(screen.getByRole('radiogroup', { name: 'Period' })).toBeTruthy();
    expect(screen.queryByText('Period')).toBeNull();
    expect(radio('Week')).toMatchObject({ disabled: true });
    expect(radio('Week').textContent?.trim()).toBe('');
    expect(radio('Week').querySelector('svg')).toBeTruthy();
    for (const part of document.querySelectorAll('[data-uifn-component]')) expect(part.getAttribute('data-uifn-size')).toBe('sm');
    radio('Month').focus();
    await fireEvent.keyDown(radio('Month'), { key: 'ArrowLeft' });
    await settle();
    expect(document.activeElement).toBe(radio('Day'));
    expect(app()).toEqual([true, 'day']);
    expect(radio('Month').tabIndex).toBe(-1);
  });

  it.each(['readOnly', 'disabled'])('blocks edits while %s and follows the app without a callback', async (flag) => {
    const onChecked = vi.fn();
    const onChoice = vi.fn();
    render(Harness, { [flag]: true, onChecked, onChoice });
    await settle();
    await fireEvent.click(screen.getByText('Alerts'));
    await fireEvent.click(radio('Day'));
    await settle();
    expect(app()).toEqual([true, 'month']);
    expect(sent().length).toBe(flag === 'disabled' ? 0 : 2);
    await fireEvent.click(screen.getByText('Set'));
    await settle();
    expect(screen.getByRole('switch').getAttribute('aria-checked')).toBe('false');
    expect(radio('Day').getAttribute('aria-checked')).toBe('true');
    expect([onChecked.mock.calls, onChoice.mock.calls]).toEqual([[], []]);
  });

  it('puts explicit references and focus handlers on the unbound button', async () => {
    const onfocus = vi.fn();
    const onblur = vi.fn();
    const { rerender } = render(Switch, { 'aria-label': 'Mute', onfocus, onblur });
    await settle();
    const button = screen.getByRole('switch', { name: 'Mute' });
    button.focus();
    button.blur();
    expect([onfocus.mock.calls.length, onblur.mock.calls.length]).toEqual([1, 1]);
    await fireEvent.click(button);
    await settle();
    expect(button.getAttribute('aria-checked')).toBe('true');
    await rerender({ 'aria-labelledby': 'own-name', 'aria-describedby': 'help' });
    await settle();
    expect([button.getAttribute('aria-labelledby'), button.getAttribute('aria-describedby')]).toEqual(['own-name', 'help']);
  });

  it.each([false, true])('starts on an enabled item or empty (nullable: %s)', async (nullable) => {
    const items = [{ value: 'a', label: 'A', disabled: true }, { value: 'b', label: 'B' }];
    render(SegmentGroup, { items, 'aria-label': 'View', defaultValue: 'a', nullable });
    await settle();
    expect(screen.getByRole('radiogroup', { name: 'View' })).toBeTruthy();
    expect(radio('B').tabIndex).toBe(0);
    expect(radio('B').getAttribute('aria-checked')).toBe(String(!nullable));
    await fireEvent.click(radio('B'));
    await settle();
    expect(radio('B').getAttribute('aria-checked')).toBe('true');
  });
});
