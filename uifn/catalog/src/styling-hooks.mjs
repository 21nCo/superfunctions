// The styling hooks of every rendered headless part. `@uifn/core` puts
// `data-scope` (the primitive's catalog id) and `data-part` (the part id in
// kebab-case) on each part; this file lists the other `data-*` attributes.
//
// Kept out of catalog-source.mjs so that a change here leaves the catalog's
// sourceSha256 and catalogSha256, which the signed registry pins, as they are.
// The adapters' conformance tests compare it with the DOM they render, and
// `node uifn/catalog/write-styling-hooks.mjs` refreshes uifn/docs/reference/styling-hooks.md.

// What @uifn/dom adds to the element it places beside its anchor.
const POSITIONED = '+side= +align= +reference-hidden +escaped';

/**
 * Per primitive: groups of parts that carry the same attributes, as
 * [part ids, attributes]. An attribute that ends in `=` has a value; any other
 * is a flag, present (and empty) only while it is true. A leading `+` marks one
 * that `@uifn/dom` adds while the part is open and placed.
 */
export const STYLING_HOOKS_SOURCE = {
  accordion: [
    ['root', 'orientation= disabled type='],
    ['item', 'state= disabled value='],
    ['header', 'value='],
    ['trigger', 'state= disabled orientation= value='],
    ['content indicator', 'state= value='],
  ],
  'alert-dialog': [
    ['root trigger portal backdrop positioner content title description action close', 'state= open modal placement='],
    ['cancel', 'state= open modal placement= autofocus='],
  ],
  'angle-slider': [
    ['root track', 'state='],
    ['thumb hiddenInput', ''],
    ['valueText', 'value='],
  ],
  autocomplete: [
    ['root label control input clear empty', 'state= disabled readonly invalid'],
    ['positioner content', `state= disabled readonly invalid ${POSITIONED}`],
    ['item', 'state= disabled readonly invalid value= highlighted'],
  ],
  avatar: [
    ['root image', 'state='],
    ['fallback', 'state= delay='],
  ],
  button: [
    ['root label spinner', 'state='],
    ['icon', ''],
  ],
  carousel: [
    ['root', 'state= orientation='],
    ['viewport', 'orientation='],
    ['item indicator', 'state='],
    ['previous next indicatorGroup', ''],
    ['liveRegion', 'message='],
  ],
  checkbox: [
    ['root label hiddenInput', 'state= disabled readonly invalid'],
    ['control indicator', 'state= disabled readonly invalid value='],
  ],
  'checkbox-group': [
    ['root label error', 'state= disabled readonly invalid'],
    ['item itemControl itemIndicator hiddenInput', 'state= disabled readonly invalid value='],
  ],
  clipboard: [
    ['root', 'state='],
    ['trigger', ''],
    ['status', 'state= message='],
  ],
  collapsible: [
    ['root trigger', 'state= disabled'],
    ['content', 'state='],
  ],
  'color-picker': [
    ['root', 'state= color-space='],
    ['label control trigger areaThumb hiddenInput', ''],
    ['positioner', POSITIONED],
    ['content', `state= ${POSITIONED}`],
    ['area', 'color-space='],
    ['channelSlider channelInput', 'channel='],
    ['swatch', 'value='],
  ],
  combobox: [
    ['root label control input trigger clear empty hiddenInput', 'state= disabled readonly invalid'],
    ['positioner content', `state= disabled readonly invalid ${POSITIONED}`],
    ['item', 'state= disabled readonly invalid value= highlighted'],
    ['itemIndicator', 'state= disabled readonly invalid value='],
  ],
  'context-menu': [
    ['root', 'state= dir='],
    ['trigger', 'state='],
    ['positioner submenuContent', `state= ${POSITIONED}`],
    ['content', `state= active-item= ${POSITIONED}`],
    ['item', 'highlighted disabled value='],
    ['itemIndicator', 'selected'],
    ['separator group groupLabel', ''],
    ['submenuTrigger', 'state= highlighted value='],
  ],
  'date-input': [
    ['root', 'state= locale= calendar='],
    ['label hiddenInput', ''],
    ['segment', 'state= segment='],
    ['error', 'message='],
  ],
  'date-picker': [
    ['root', 'state= locale= calendar='],
    ['label input segment trigger previous next grid cellTrigger hiddenInput', ''],
    ['positioner content', POSITIONED],
    ['header', 'month='],
    ['gridLabel', 'value='],
    ['cell', 'outside'],
  ],
  dialog: [
    ['root trigger portal backdrop positioner content title description close', 'state= open modal placement='],
  ],
  drawer: [
    ['root trigger portal backdrop positioner content handle title description close', 'state= open modal placement= side= drag='],
  ],
  editable: [
    ['root label preview input control submit cancel error hiddenInput', 'state= disabled readonly composing'],
  ],
  field: [
    ['root', 'state= disabled'],
    ['label', 'disabled'],
    ['control', 'state='],
    ['description error requiredIndicator', ''],
  ],
  fieldset: [
    ['root content', 'state='],
    ['legend description error', ''],
  ],
  'file-upload': [
    ['root label dropzone trigger input itemGroup error', 'state= disabled'],
    ['item itemName itemSize itemDelete', 'state= disabled index='],
    ['status', 'state= count='],
  ],
  'floating-panel': [
    ['root trigger header title description dragHandle close', 'state= open modal placement= interaction='],
    ['positioner content', `state= open modal placement= interaction= ${POSITIONED}`],
    ['resizeHandle', 'state= open modal placement= interaction= edge='],
  ],
  form: [
    ['root', 'state= disabled'],
    ['errorSummary', ''],
    ['actions', 'disabled'],
  ],
  'hover-card': [
    ['root trigger arrow', 'state= open modal placement='],
    ['positioner content', `state= open modal placement= ${POSITIONED}`],
  ],
  'image-cropper': [
    ['root', 'state= disabled'],
    ['viewport image cropArea status', 'state='],
    ['handle', 'handle='],
    ['zoomControl', ''],
  ],
  input: [
    ['root', 'state='],
  ],
  listbox: [
    ['root label content', 'state= disabled readonly invalid'],
    ['item itemIndicator group groupLabel hiddenInput', 'state= disabled readonly invalid value='],
  ],
  marquee: [
    ['root', 'state= direction= pause-on-hover pause-on-focus'],
    ['viewport item', ''],
    ['track', 'state='],
  ],
  menu: [
    ['root', 'state= dir='],
    ['trigger', 'state='],
    ['positioner submenuContent', `state= ${POSITIONED}`],
    ['content', `state= active-item= ${POSITIONED}`],
    ['item', 'highlighted disabled value='],
    ['itemIndicator', 'selected'],
    ['separator group groupLabel', ''],
    ['submenuTrigger', 'state= highlighted value='],
  ],
  menubar: [
    ['root', 'dir='],
    ['menu', 'value='],
    ['trigger submenuTrigger', 'state= value='],
    ['content submenuContent', 'state='],
    ['item', 'highlighted value='],
  ],
  meter: [
    ['root range', 'state='],
    ['label valueText', 'value='],
    ['track', ''],
  ],
  'navigation-menu': [
    ['root', 'orientation= dir='],
    ['list', ''],
    ['item', 'value='],
    ['trigger content viewport', 'state='],
    ['link', 'active'],
    ['indicator', 'state= value='],
  ],
  'number-input': [
    ['root label control input increment decrement scrubber hiddenInput error', 'state= disabled readonly composing'],
  ],
  pagination: [
    ['root', 'disabled'],
    ['list previous next', ''],
    ['item', 'page='],
    ['pageTrigger', 'selected page='],
    ['ellipsis', 'position='],
  ],
  'password-input': [
    ['root label input visibilityTrigger strength error', 'state= disabled readonly composing'],
  ],
  'pin-input': [
    ['root label control input hiddenInput error', 'state= disabled readonly composing'],
  ],
  popover: [
    ['root anchor trigger title description arrow close', 'state= open modal placement='],
    ['positioner content', `state= open modal placement= ${POSITIONED}`],
  ],
  progress: [
    ['root range circle', 'state='],
    ['label valueText', 'value='],
    ['track', ''],
  ],
  'qr-code': [
    ['root', 'state= error-correction='],
    ['image', 'module-count='],
    ['caption', ''],
  ],
  'radio-group': [
    ['root label error', 'state= disabled readonly invalid'],
    ['item itemControl itemIndicator hiddenInput', 'state= disabled readonly invalid value='],
  ],
  'rating-group': [
    ['root label control hiddenInput', ''],
    ['item itemIndicator', 'state='],
    ['valueText', 'value='],
  ],
  'scroll-area': [
    ['root', 'type= corner'],
    ['viewport', 'state= type='],
    ['content corner', 'state='],
    ['scrollbar thumb', 'state= orientation='],
  ],
  'segment-group': [
    ['root label indicator hiddenInput', 'state= disabled readonly invalid'],
    ['item itemText', 'state= disabled readonly invalid value='],
  ],
  select: [
    ['root label control trigger valueText clear', 'state= disabled readonly invalid'],
    ['positioner content', `state= disabled readonly invalid ${POSITIONED}`],
    ['item itemText itemIndicator group groupLabel hiddenInput', 'state= disabled readonly invalid value='],
    ['native', 'disabled readonly invalid'],
  ],
  separator: [
    ['root', 'orientation= decorative'],
  ],
  'signature-pad': [
    ['root', 'state='],
    ['label clear undo hiddenInput', ''],
    ['canvas', 'state= readonly'],
    ['status', 'message='],
  ],
  slider: [
    ['root', 'state= orientation= dir='],
    ['label hiddenInput', ''],
    ['control range', 'orientation='],
    ['track', 'state= orientation='],
    ['thumb', 'state= index= orientation='],
    ['valueText', 'value='],
  ],
  splitter: [
    ['root', 'orientation= dir='],
    ['panel', 'state= index='],
    ['resizeTrigger resizeHandle', 'state='],
  ],
  steps: [
    ['root', 'state= orientation='],
    ['list content completed', ''],
    ['item trigger indicator separator', 'state='],
  ],
  switch: [
    ['root control thumb', 'state= disabled'],
    ['label', 'disabled'],
    ['hiddenInput', 'state='],
  ],
  tabs: [
    ['root', 'orientation= dir= disabled'],
    ['list', 'orientation='],
    ['trigger content', 'state= value='],
    ['indicator', 'value= orientation='],
  ],
  'tags-input': [
    ['root label control input clear error', 'state= disabled readonly invalid'],
    ['item itemText itemDelete hiddenInput', 'state= disabled readonly invalid value='],
  ],
  timer: [
    ['root', 'state= direction='],
    ['value', 'value='],
    ['start pause reset', ''],
    ['status', 'message='],
  ],
  toast: [
    ['viewport', 'state= placement='],
    ['root', 'state= swipe='],
    ['title description', 'value='],
    ['action', 'toast-id='],
    ['close', ''],
  ],
  toggle: [
    ['root', 'state= disabled readonly invalid value='],
  ],
  'toggle-group': [
    ['root', 'state= disabled readonly invalid'],
    ['item', 'state= disabled readonly invalid value='],
  ],
  toolbar: [
    ['root separator', 'orientation='],
    ['button link', 'state= disabled value='],
    ['toggleGroup', 'value='],
  ],
  tooltip: [
    ['root arrow', 'state= open modal placement='],
    ['positioner content', `state= open modal placement= ${POSITIONED}`],
    ['trigger', 'state= open modal placement= disabled'],
  ],
  tour: [
    ['root portal backdrop spotlight title description previous skip close progress', 'state= open modal placement= step= phase='],
    ['positioner content', `state= open modal placement= step= phase= ${POSITIONED}`],
    ['next', 'state= open modal placement= step= phase= autofocus='],
  ],
  'tree-view': [
    ['root', 'dir='],
    ['label itemText', ''],
    ['tree', 'selection-mode='],
    ['item', 'state= selected status= loading'],
    ['itemTrigger branch indicator', 'state='],
  ],
  badge: [
    ['root', 'state= variant='],
  ],
  breadcrumb: [
    ['root list item link page separator ellipsis', 'state='],
  ],
  card: [
    ['root', 'state= elevated'],
    ['header title description action content footer', 'state='],
  ],
  command: [
    ['root label input list empty loading hiddenInput', 'state= disabled readonly invalid'],
    ['group groupHeading itemIndicator separator shortcut', 'state= disabled readonly invalid value='],
    ['item', 'state= disabled readonly invalid value= highlighted'],
  ],
  'input-group': [
    ['root addon text control input textarea button', 'state= disabled invalid'],
  ],
  skeleton: [
    ['root', 'state='],
  ],
  table: [
    ['root table header body footer row head cell caption', 'state= striped'],
  ],
  textarea: [
    ['root', 'state= resize='],
  ],
};

const words = (value) => value.split(' ').filter(Boolean);

export function toStylingName(id) {
  return id.replace(/([a-z0-9])(?=[A-Z])/g, '$1-').toLowerCase();
}

/** Every catalog part in canonical order, with its hooks. Throws when the source and the catalog name different parts. */
export function createStylingHooks(catalog, source = STYLING_HOOKS_SOURCE) {
  const unknown = Object.keys(source).filter((id) => !catalog.primitives.some((primitive) => primitive.id === id));
  if (unknown.length) throw new Error(`Styling hooks name primitives outside the catalog: ${unknown.join(', ')}`);
  return catalog.primitives.map((primitive) => {
    const byPart = new Map();
    for (const [parts, attributes] of source[primitive.id] ?? []) {
      for (const part of words(parts)) {
        if (byPart.has(part)) throw new Error(`Styling hooks list ${primitive.id}.${part} twice.`);
        byPart.set(part, words(attributes).map((attribute) => ({
          name: `data-${attribute.replace(/^\+|=$/g, '')}`,
          kind: attribute.endsWith('=') ? 'value' : 'flag',
          source: attribute.startsWith('+') ? 'dom' : 'core',
        })));
      }
    }
    const anatomy = primitive.anatomy.map((part) => part.id);
    const missing = anatomy.filter((part) => !byPart.has(part));
    const extra = [...byPart.keys()].filter((part) => !anatomy.includes(part));
    if (missing.length || extra.length) {
      throw new Error(`Styling hooks of ${primitive.id} differ from its anatomy (missing: ${missing.join(', ') || 'none'}; extra: ${extra.join(', ') || 'none'}).`);
    }
    return {
      id: primitive.id,
      name: primitive.name,
      parts: anatomy.map((id) => ({ id, scope: primitive.id, part: toStylingName(id), attributes: byPart.get(id) })),
    };
  });
}

/** When `@uifn/dom` places this part itself; a positioner always is. A longer condition would widen the table's columns. */
const PLACEMENT_CONDITIONS = {
  content: ' (placement hooks apply when no positioner is rendered)',
  submenuContent: ' (placement hooks: see below the table)',
};

/** The generated reference: one table row per part. */
export function stylingHooksMarkdown(catalog) {
  const rows = createStylingHooks(catalog).flatMap((primitive) => primitive.parts.map((part) => {
    const attributes = part.attributes.map(({ name, kind }) => `\`${name}${kind === 'value' ? '="…"' : ''}\``).join(', ');
    const condition = part.attributes.some(({ source }) => source === 'dom') ? PLACEMENT_CONDITIONS[part.id] ?? '' : '';
    return `| ${primitive.name} | \`${part.scope}\` | \`${part.part}\` | ${attributes || 'none'}${condition} |`;
  }));
  return `# Styling hooks

Every rendered headless part in React, Svelte and Solid carries \`data-scope\` and \`data-part\`. The last column lists its other data attributes. One written with \`="…"\` has a value. Any other is there, without a value, only while it is true. An attribute whose value is not set is left out.

\`data-side\`, \`data-align\`, \`data-reference-hidden\` and \`data-escaped\` apply once an open popup is placed.

| Primitive | \`data-scope\` | \`data-part\` | Other attributes |
| --- | --- | --- | --- |
${rows.join('\n')}

A \`submenu-content\` part has the placement hooks only while \`@uifn/dom\` positions that element itself:

- In ContextMenu, while the open menu is taller than the viewport and the binding caps its height. The part must be the outermost absolutely or fixed positioned element of the open submenu. The hooks are absent when your styles keep control of the menu's height or overflow, or already fix the part to the viewport.
- In ContextMenu and Menu, when the \`submenus\` option of \`@uifn/dom\` lists the part without a positioner.
`;
}
