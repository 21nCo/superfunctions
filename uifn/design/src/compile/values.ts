import type { DesignProp } from '../types';

type Fields = Record<string, unknown>;

/** An object type's fields (a trailing "?" marks an optional one) and any rule their types cannot express. */
interface Shape {
  fields: Record<string, string>;
  valid?: (value: Fields) => boolean;
}

const NON_JSON_TYPES = new Set(['date-predicate', 'file[]', 'function', 'value-formatter']);

/** Names the catalog, or a type below, gives to a type that is not one object. */
const ALIASES: Record<string, string> = {
  TItem: 'string | number | selection-item',
  UIFnSelectionValue: 'string | string[] | null',
  stroke: 'stroke-point[]',
  scalar: 'string | number | boolean',
};

const commonFields = {
  'id?': 'string', 'textValue?': 'string', 'disabled?': 'boolean', 'serializedValue?': 'string', 'group?': 'string',
};
const optionFields = { ...commonFields, value: 'string', label: 'string' };

/** The fields UIfn's components declare for the catalog's named object types. */
const SHAPES: Record<string, Shape> = {
  AutocompleteItem: { fields: optionFields },
  ComboboxItem: { fields: optionFields },
  CommandItem: { fields: { ...optionFields, 'keywords?': 'string[]' } },
  SelectOption: { fields: optionFields },
  'selection-item': {
    fields: { ...commonFields, 'label?': 'string' },
    // A list serializes a scalar value itself; any other value needs its own serialized form.
    valid: ({ value, serializedValue }) => value === undefined || serializedValue !== undefined || accepts('scalar', value),
  },
  'structured-date': {
    fields: { calendar: '"gregory"', year: 'number', month: 'number', day: 'number' },
    valid: ({ year, month, day }) => {
      const date = new Date(0);
      date.setUTCFullYear(year as number, (month as number) - 1, day as number);
      return date.getUTCFullYear() === year && date.getUTCMonth() + 1 === month && date.getUTCDate() === day;
    },
  },
  rect: { fields: { x: 'number', y: 'number', width: 'number', height: 'number' } },
  'stroke-point': { fields: { x: 'number', y: 'number', pressure: 'number', time: 'number' } },
  toast: {
    fields: {
      id: 'string', 'title?': 'string', 'description?': 'string', 'duration?': 'number | null',
      'politeness?': '"polite" | "assertive"', 'dedupeKey?': 'string',
    },
  },
  'toast-messages': { fields: { 'dismissed?': 'string' } },
  'tour-step': { fields: { id: 'string', title: 'string', target: 'string', 'description?': 'string' } },
  'tree-node': {
    fields: {
      id: 'string', 'textValue?': 'string', 'disabled?': 'boolean', 'children?': 'tree-node[]', 'hasChildren?': 'boolean',
      'status?': '"pending" | "current" | "complete" | "error"',
    },
  },
};

/** Props whose component type differs from the catalog's. Null marks a prop the component does not have. */
const COMPONENT_TYPES: Record<string, string | null> = {
  'alert-dialog.initialFocus': null,
  'alert-dialog.restoreFocus': null,
  'autocomplete.filter': null,
  'clipboard.timeout': null,
  'clipboard.value': null,
  'dialog.initialFocus': null,
  'dialog.restoreFocus': null,
  'password-input.visible': null,
  'pin-input.otp': null,
  'progress.indeterminate': null,
  'select.items': 'readonly (SelectOption | string)[]',
  'switch.readOnly': null,
  'tags-input.allowDuplicates': null,
  'tags-input.max': null,
  'toast.messages': 'toast-messages',
};

/** Props the components turn into collections, which refuse an empty or repeated key. */
const KEYED = new Set([
  'accordion.items', 'autocomplete.items', 'combobox.items', 'command.items', 'listbox.items', 'select.items',
  'tags-input.defaultValue', 'tags-input.value', 'tour.steps', 'tree-view.items',
]);

/** The most entries a component may build from a number, so that a short file cannot make it build an endless list. */
const MAX_GENERATED = 1000;

type Rule = [valid: (value: never) => boolean, reason: string];

const notEmpty: Rule = [(value: string) => value !== '', 'Value must not be empty.'];
const notNegative: Rule = [(value: number) => value >= 0, 'Value must not be negative.'];
const positive: Rule = [(value: number) => value > 0, 'Value must be greater than zero.'];
const NUMBER = '[+-]?(?:\\d+(?:\\.\\d*)?|\\.\\d+)';
const COLOR = new RegExp(
  `^(?:#(?:[\\da-f]{3,4}|[\\da-f]{6}|[\\da-f]{8})|rgba?\\(\\s*${NUMBER}(?:\\s+${NUMBER}){2}(?:\\s*/\\s*${NUMBER}%?)?\\s*\\))$`, 'i',
);
const color: Rule = [
  (value: string) => COLOR.test(value.trim()),
  'A color picker reads only hex colors and rgb() with spaces, such as "#336699" or "rgb(51 102 153)".',
];
const validLocale = (value: string): boolean => {
  try {
    return Intl.getCanonicalLocales(value).length > 0;
  } catch {
    return false;
  }
};
const locale: Rule = [validLocale, 'Value is not a valid locale, such as "en-US".'];
const dateLocale: Rule = [
  (value: string) => validLocale(value) && validLocale(`${value}-u-ca-gregory`),
  'A date locale must be valid without a Unicode extension, such as "en-US".',
];
/** A date picker draws six full weeks around a month, and those of the two end months pass the limits of a JavaScript date. */
const monthGrid: Rule = [
  ({ year, month }: { year: number; month: number }) => !(year === -271821 && month === 4) && !(year === 275760 && month === 9),
  'A date picker cannot show the first or last month that a JavaScript date can hold.',
];

/** Values of the right type that the component still refuses, by throwing when it renders. */
const RULES: Record<string, Rule> = {
  'angle-slider.step': positive,
  'color-picker.defaultValue': color,
  'color-picker.value': color,
  'date-input.locale': dateLocale,
  'date-picker.defaultValue': monthGrid,
  'date-picker.locale': dateLocale,
  'date-picker.value': monthGrid,
  'image-cropper.src': notEmpty,
  'number-input.locale': locale,
  'pagination.count': notNegative,
  'qr-code.label': notEmpty,
  'qr-code.value': notEmpty,
  'slider.step': positive,
  'steps.count': [(value: number) => value <= MAX_GENERATED, `Value must not be greater than ${MAX_GENERATED}.`],
  'timer.announceInterval': notNegative,
  'timer.defaultRemaining': notNegative,
  'timer.duration': notNegative,
  'timer.remaining': notNegative,
};

const DEFAULT_MAX: Record<string, number> = { slider: 100, 'angle-slider': 360 };
/** The characters that fit in the largest QR code of each error correction level. */
const QR_CAPACITY: Record<string, number> = { L: 2953, M: 2331, Q: 1663, H: 1273 };

/** Check a JSON value against a type as the catalog prints it. */
function accepts(type: string, value: unknown): boolean {
  if (NON_JSON_TYPES.has(type)) return false;
  // Split on the union's own delimiters, not on those inside parentheses.
  const options = type.split(/ \| (?![^(]*\))/);
  if (options.length > 1) return options.some((option) => accepts(option, value));
  const item = /^(?:readonly )?(?:\((.+)\)|(.+))\[\]$/.exec(type);
  if (item) return Array.isArray(value) && value.every((entry) => accepts(item[1] ?? item[2], entry));
  if (['boolean', 'number', 'string'].includes(type)) return typeof value === type;
  if (type === 'null') return value === null;
  const literal = /^(["'])(.*)\1$/.exec(type);
  if (literal) return value === literal[2];
  if (Object.hasOwn(ALIASES, type)) return accepts(ALIASES[type], value);
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  if (!Object.hasOwn(SHAPES, type)) return true;
  const { fields, valid } = SHAPES[type];
  const record = value as Fields;
  return Object.entries(fields).every(([field, fieldType]) => {
    const name = field.replace('?', '');
    return Object.hasOwn(record, name) ? accepts(fieldType, record[name]) : name !== field;
  }) && (!valid || valid(record));
}

/** The keys a collection reads from its items, including the nested items of a tree. */
function keys(items: readonly unknown[]): unknown[] {
  return items.flatMap((item) => {
    if (typeof item !== 'object' || item === null) return [item];
    const { id, value, children } = item as Fields;
    return [id ?? value, ...(Array.isArray(children) ? keys(children) : [])];
  });
}

/** Why the component cannot take this value for a prop of the given catalog type, if it cannot. */
export function propProblem(primitive: string, name: string, catalogType: string, value: unknown): string | undefined {
  const prop = `${primitive}.${name}`;
  const type = Object.hasOwn(COMPONENT_TYPES, prop) ? COMPONENT_TYPES[prop] : catalogType;
  if (type === null) return 'The UIfn component does not support this catalog prop.';
  if (!accepts(type, value)) return `Value does not match the type ${type}, or lacks a field its component needs.`;
  if (Object.hasOwn(RULES, prop)) {
    const [valid, reason] = RULES[prop];
    if (!valid(value as never)) return reason;
  }
  if (!KEYED.has(prop)) return undefined;
  const found = keys(value as unknown[]);
  if (prop === 'tour.steps' && found.length === 0) return 'A tour needs at least one step.';
  const usable = found.every((key) => typeof key === 'number' || (typeof key === 'string' && key !== ''));
  if (!usable || new Set(found.map(String)).size < found.length) return 'Every item needs its own non-empty id or value.';
  return undefined;
}

/** The prop whose value the component refuses because of its other props, and why. Each prop is valid on its own. */
export function combinationProblem(primitive: string, props: Fields): [name: string, reason: string] | undefined {
  if (primitive === 'accordion') {
    const name = props.value === undefined ? 'defaultValue' : 'value';
    const items = (props.items ?? []) as string[];
    const selected = [props[name] ?? []].flat() as string[];
    // A single accordion reads only the first value, and an empty string selects nothing.
    const used = props.type === 'multiple' ? selected : selected.slice(0, 1);
    if (items.length && used.some((value) => value !== '' && !items.includes(value))) return [name, 'Value is not one of the accordion\'s items.'];
  }
  if (primitive === 'input' && typeof props.type === 'string' && props.type.toLowerCase() === 'file') {
    const name = props.value === undefined ? 'defaultValue' : 'value';
    if (typeof props[name] === 'string' && props[name] !== '') return [name, 'A file input cannot start with a non-empty value.'];
  }
  if (Object.hasOwn(DEFAULT_MAX, primitive)) {
    const { min = 0, max = DEFAULT_MAX[primitive] } = props as { min?: number; max?: number };
    if (min > max) return [props.max === undefined ? 'min' : 'max', `The minimum (${min}) is greater than the maximum (${max}).`];
  }
  if (primitive === 'pagination') {
    const { count = 0, pageSize = 10, siblingCount = 1 } = props as { count?: number; pageSize?: number; siblingCount?: number };
    const pages = Math.ceil(Math.floor(count) / Math.max(1, Math.floor(pageSize)));
    // The component steps through page numbers one by one, which never ends once adding one no longer changes them.
    if (pages > Number.MAX_SAFE_INTEGER) return ['count', 'Value makes more pages than the pagination can number.'];
    // The most entries on any page: both ends, two ellipses, and the current page with its siblings.
    const entries = Math.min(pages, Math.max(0, Math.floor(siblingCount)) * 2 + 5);
    if (entries > MAX_GENERATED) return ['siblingCount', `The pagination would show ${entries} entries, more than the ${MAX_GENERATED} allowed.`];
  }
  if (primitive === 'qr-code') {
    const capacity = QR_CAPACITY[(props.errorCorrection ?? 'M') as string];
    if ((props.value as string).length > capacity) return ['value', `Value is longer than the ${capacity} characters this QR code can hold.`];
  }
  return undefined;
}

/** The value in the form the component reads: a file upload takes its accepted types as one comma-separated string. */
export function componentValue(primitive: string, name: string, value: DesignProp): DesignProp {
  return primitive === 'file-upload' && name === 'accept' && Array.isArray(value) ? value.join(',') : value;
}
