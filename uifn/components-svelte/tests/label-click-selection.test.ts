// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { Checkbox } from '../src/generated/checkbox/index.js';
import { RadioGroup } from '../src/generated/radio-group/index.js';
import LabelClickHarness from '../../svelte/tests/fixtures/LabelClickHarness.svelte';

afterEach(() => cleanup());

it('changes a styled Checkbox and RadioGroup once from a click on the label text', async () => {
  const onChecked = vi.fn();
  const onRadio = vi.fn();
  render(LabelClickHarness, { props: { Checkbox, RadioGroup, checked: false, radio: 'a', onChecked, onRadio } });
  await fireEvent.click(screen.getByTestId('checkbox-text'));
  await fireEvent.click(screen.getByTestId('b-text'));
  await waitFor(() => expect(screen.getByTestId('app').textContent).toBe('[true,"b"]'));
  expect(screen.getByTestId('checkbox-box').getAttribute('aria-checked')).toBe('true');
  expect(screen.getByTestId('b-box').getAttribute('aria-checked')).toBe('true');
  expect(Object.fromEntries(new FormData(screen.getByTestId<HTMLFormElement>('form')))).toEqual({ agree: 'on', pick: 'b' });
  expect(onChecked.mock.calls).toEqual([[true]]);
  expect(onRadio.mock.calls).toEqual([['b']]);
});
