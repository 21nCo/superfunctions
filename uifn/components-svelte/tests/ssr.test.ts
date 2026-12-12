import { render } from 'svelte/server';
import { describe, expect, it } from 'vitest';
import { Combobox, Select } from '../src/composed/index.js';

describe('composed Select on the server', () => {
  it('renders a non-nullable Select on its first enabled item in the trigger and the hidden input', () => {
    const { body } = render(Select, {
      props: { items: [{ value: 'a', label: 'Alpha', disabled: true }, { value: 'b', label: 'Beta' }], nullable: false, placeholder: 'Choose', name: 'letter', 'aria-label': 'Letter' },
    });
    const trigger = /<button\b[^>]*data-uifn-part="trigger"[^>]*>([\s\S]*?)<\/button>/.exec(body);
    expect(trigger?.[1]?.split(/<[^>]*>/).join('').trim()).toBe('Beta');
    expect(body).toMatch(/<input\b[^>]*name="letter"[^>]*value="b"|<input\b[^>]*value="b"[^>]*name="letter"/);
  });

  it('defaults a non-nullable Select to the first enabled item in the order its groups render', () => {
    const { body } = render(Select, {
      props: {
        items: [{ value: 'x', label: 'Ex', group: 'One', disabled: true }, { value: 'y', label: 'Why', group: 'Two' }, { value: 'z', label: 'Zed', group: 'One' }],
        nullable: false,
        name: 'letter',
        'aria-label': 'Letter',
      },
    });
    expect(body).toMatch(/<input\b[^>]*name="letter"[^>]*value="z"|<input\b[^>]*value="z"[^>]*name="letter"/);
  });

  it('renders a Combobox with a value showing the chosen label in its input', () => {
    const { body } = render(Combobox, {
      props: { items: [{ value: 'a', label: 'Alpha' }, { value: 'b', label: 'Beta' }], value: 'b', 'aria-label': 'Letter' },
    });
    expect(body).toMatch(/<input\b[^>]*role="combobox"[^>]*value="Beta"|<input\b[^>]*value="Beta"[^>]*role="combobox"/);
  });
});
