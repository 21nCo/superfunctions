import { render } from 'svelte/server';
import { describe, expect, it } from 'vitest';
import { Select } from '../src/composed/index.js';

describe('composed Select on the server', () => {
  it('renders a non-nullable Select on its first enabled item in the trigger and the hidden input', () => {
    const { body } = render(Select, {
      props: { items: [{ value: 'a', label: 'Alpha', disabled: true }, { value: 'b', label: 'Beta' }], nullable: false, placeholder: 'Choose', name: 'letter', 'aria-label': 'Letter' },
    });
    const trigger = /<button\b[^>]*data-uifn-part="trigger"[^>]*>([\s\S]*?)<\/button>/.exec(body);
    expect(trigger?.[1]?.replace(/<!--[\s\S]*?-->|<[^>]+>/g, '').trim()).toBe('Beta');
    expect(body).toMatch(/<input\b[^>]*name="letter"[^>]*value="b"|<input\b[^>]*value="b"[^>]*name="letter"/);
  });
});
