// A list long enough to scroll inside a popup capped at 160px, shared by every framework's fixture.
export const LONG_POPUP_OPTIONS = Array.from({ length: 40 }, (_, index) => ({
  value: `option-${index + 1}`,
  label: `Option ${index + 1}`,
}));

/** React takes camel-cased style keys, Solid takes CSS property names and Svelte a style string. */
export const LONG_POPUP_REACT_STYLE = { maxHeight: 160, overflowY: 'auto' } as const;
export const LONG_POPUP_SOLID_STYLE = { 'max-height': '160px', 'overflow-y': 'auto' } as const;
export const LONG_POPUP_LIST_CSS = 'max-height: 160px; overflow-y: auto';
