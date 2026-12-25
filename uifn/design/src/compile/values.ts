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
  if (!KEYED.has(prop)) return undefined;
  const found = keys(value as unknown[]);
  if (prop === 'tour.steps' && found.length === 0) return 'A tour needs at least one step.';
  const usable = found.every((key) => typeof key === 'number' || (typeof key === 'string' && key !== ''));
  if (!usable || new Set(found.map(String)).size < found.length) return 'Every item needs its own non-empty id or value.';
  return undefined;
}

/** The value in the form the component reads: a file upload takes its accepted types as one comma-separated string. */
export function componentValue(primitive: string, name: string, value: DesignProp): DesignProp {
  return primitive === 'file-upload' && name === 'accept' && Array.isArray(value) ? value.join(',') : value;
}
