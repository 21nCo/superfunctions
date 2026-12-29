import { component, text } from './compile-fixtures.mjs';

export const alternatives = (...branches) => ({
  kind: 'alternatives', slot: 'heading', default: 'v0', alternatives: branches.map((nodes, index) => ({ name: `v${index}`, nodes })),
});

const items = [{ value: 'a', label: 'Apple' }, { value: 'b', label: ' ' }];
const select = (props, slots) => component('select', { items, ...props }, slots);
const badge = (...nodes) => component('badge', {}, { root: nodes });
/** Pickers, by the slot that opens their popup. The popup leaves the title only when that slot is rendered. */
const pickers = Object.entries({ autocomplete: 'input', 'color-picker': 'trigger', combobox: 'trigger', 'date-picker': 'trigger' });
const picker = (id, slots) => component(id, ['autocomplete', 'combobox'].includes(id) ? { items } : {}, slots);
/** The example theme's value of a token, which a select compares with its item keys. */
const primary = { $token: 'text.primary' };
const tokenItems = (label) => [{ value: 'a', label: 'Apple' }, { value: 'oklch(20% 0.02 250)', label }];
/** Title components, by whether they show text in the title. */
export const titleComponents = {
  named: [
    badge(text('Settings')),
    badge(text(' '), badge(text('Settings'))),
    badge(alternatives([text('Settings')], [text('Preferences')])),
    component('button', {}, { icon: [], label: [text('Settings')] }),
    component('menu', {}, { trigger: [text('Settings')], content: [] }),
    component('popover', {}, { trigger: [text('Settings')] }),
    select({}, { valueText: [] }),
    select({ defaultValue: 'b' }, { valueText: [text('Settings')] }),
    select({ value: 'a' }, { valueText: [] }),
    select({ value: 'other' }, { valueText: [] }),
    select({ items: ['Apple'] }, { native: [] }),
    select({ value: '' }, { native: [] }),
    // A select without a selection starts on its first enabled item, and an item with an empty label shows its key.
    select({ value: null }, { valueText: [] }),
    select({ value: [] }, { valueText: [] }),
    select({ multiple: true, value: [] }, { valueText: [] }),
    select({ items: [{ value: 'a', label: '' }] }, { valueText: [] }),
    select({ items: [{ value: 'a', label: '' }] }, { native: [] }),
    select({ items: [{ value: 'a', label: 'Apple', disabled: true }, { value: 'b', label: 'Pear' }], defaultValue: 'a' }, { valueText: [] }),
    select({ value: ['a', 'b'] }, { valueText: [] }),
    select({ defaultValue: ['other', 'b'] }, { valueText: [] }),
    select({ multiple: true, value: ['b', 'a'] }, { valueText: [] }),
    select({ items: tokenItems('Primary'), value: primary }, { valueText: [] }),
    select({ items: tokenItems('Primary'), defaultValue: primary }, { valueText: [] }),
    ...pickers.map(([id]) => picker(id, { content: [text('Settings')] })),
    ...pickers.map(([id, opener]) => picker(id, { label: [text('Settings')], [opener]: [], content: [] })),
    ...pickers.map(([id, opener]) => picker(id, { [opener]: [], positioner: [text('Settings')] })),
    picker('combobox', { input: [], content: [text('Settings')] }),
  ],
  unnamed: [
    badge(),
    badge(text(' \n')),
    badge(badge(text(' '))),
    badge({ ...alternatives([], [text('Settings')]), slot: 'other-heading' }),
    component('separator', {}),
    component('button', {}, { icon: [], label: [text(' ')] }),
    component('hover-card', {}, { content: [text('Settings')] }),
    component('menu', {}, { content: [text('Settings')] }),
    component('popover', {}, { title: [text('Settings')], content: [] }),
    component('dialog', {}, { title: [text('Settings')] }),
    select({}, { label: [] }),
    select({}, { valueText: [text(' ')] }),
    select({ value: '' }, { valueText: [] }),
    select({ defaultValue: 'b' }, { valueText: [] }),
    select({ items: [] }, { native: [], valueText: [] }),
    select({}, { content: [text('Settings')] }),
    select({ value: ['b', 'a'] }, { valueText: [] }),
    select({ defaultValue: ['b', 'a'] }, { valueText: [] }),
    select({ multiple: true, value: ['b', 'b'] }, { valueText: [] }),
    select({ items: tokenItems(' '), value: primary }, { valueText: [] }),
    ...pickers.map(([id, opener]) => picker(id, { [opener]: [], content: [text('Settings')] })),
    ...pickers.map(([id, opener]) => picker(id, { [opener]: [], positioner: [text('Settings')], content: [] })),
  ],
};
