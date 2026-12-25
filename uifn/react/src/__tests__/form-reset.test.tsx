import * as React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { Input, Textarea } from '../index';

afterEach(cleanup);

const field = () => screen.getByTestId<HTMLInputElement | HTMLTextAreaElement>('field');
const reset = () => act(() => screen.getByTestId<HTMLFormElement>('form').reset());

describe('a form reset', () => {
  it.each([['Input', Input.Root], ['Textarea', Textarea.Root]] as const)('takes back the text typed in the %s, also after a later update', (_name, Root) => {
    const Control = Root as typeof Input.Root;
    const page = (invalid: boolean) => <form data-testid="form"><Control defaultValue="start" invalid={invalid} data-testid="field" /></form>;
    const { rerender } = render(page(true));
    fireEvent.change(field(), { target: { value: 'typed' } });
    expect(field().value).toBe('typed');
    reset();
    expect(field().value).toBe('start');
    rerender(page(false));
    expect(field().value).toBe('start');
  });

  it('puts a Textarea with a value on its defaultValue', () => {
    render(<form data-testid="form"><Textarea.Root value="shown" defaultValue="reset" readOnly data-testid="field" /></form>);
    expect(field().value).toBe('shown');
    reset();
    expect(field().value).toBe('reset');
  });
});
