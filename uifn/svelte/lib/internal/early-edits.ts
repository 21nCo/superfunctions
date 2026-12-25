import type { UIFnPartProps } from '@uifn/core/parts';

/**
 * What a person typed, ticked or picked in a server-rendered control before the scripts loaded, or what the browser
 * put back in it. Only the controls that take such edits import this module.
 */
export interface SvelteEarlyEdit {
  /** The part's first props, with the live value in place of the stored one. */
  keep(props: UIFnPartProps): UIFnPartProps;
  /** Tells the app through the event a later edit sends; the part's handlers are attached by then. */
  report(): void;
}

export type SvelteEarlyEditReader = (node: HTMLElement) => SvelteEarlyEdit | undefined;

const lines = (text: string) => text.replace(/\r\n?/g, '\n');
const send = (node: HTMLElement, type: 'input' | 'change') => {
  node.dispatchEvent(new Event(type, { bubbles: true }));
};
const withAttribute = (props: UIFnPartProps, name: string, value: string | boolean): UIFnPartProps => (
  { ...props, attributes: { ...props.attributes, [name]: value } }
);

/** The value the browser gives an untouched input; a colour, range, date or number field corrects its default. */
function untouchedValue(node: HTMLInputElement): string {
  const untouched = node.ownerDocument.createElement('input');
  // In the element's own order, because some of them correct the value as they are set.
  for (const { name, value } of Array.from(node.attributes)) {
    if (['type', 'min', 'max', 'step', 'multiple', 'value'].includes(name)) untouched.setAttribute(name, value);
  }
  return untouched.value;
}

/** Input and Textarea. The browser does not let a script keep a file field's choice, so that one is left alone. */
export const readSvelteTextEdit: SvelteEarlyEditReader = (element) => {
  const node = element as HTMLInputElement | HTMLTextAreaElement;
  if (node.type === 'file') return undefined;
  const { value } = node;
  const untouched = node.localName === 'textarea' ? lines(node.defaultValue) : untouchedValue(node as HTMLInputElement);
  if (value === untouched) return undefined;
  let told = true;
  return {
    keep(props) {
      if (props.attributes?.value !== undefined) return withAttribute(props, 'value', value);
      // An Input takes text it reports as its own value: a later update could drop it, and a reset would keep it. So
      // without a value of the app the text stays with the browser, and nothing is reported.
      told = node.localName === 'textarea';
      return props;
    },
    report: () => {
      if (told) send(node, 'input');
    },
  };
};

/** The native input of a Checkbox or of one RadioGroup item. */
export const readSvelteChoiceEdit: SvelteEarlyEditReader = (element) => {
  const node = element as HTMLInputElement;
  const { checked } = node;
  if (checked === node.defaultChecked) return undefined;
  return {
    keep: (props) => withAttribute(props, 'checked', checked),
    // The radio that lost the choice stays silent: the one that got it reports the change.
    report: () => {
      if (node.type !== 'radio' || checked) send(node, 'change');
    },
  };
};

/** Select.Native. Its options are put on the stored choice as it mounts, so the live choice is put back first. */
export const readSvelteSelectEdit: SvelteEarlyEditReader = (element) => {
  const node = element as HTMLSelectElement;
  const chosen = (select: HTMLSelectElement) => Array.from(select.options, (option) => option.selected);
  const live = chosen(node);
  // A copy takes the options' defaults, not what a person picked.
  const untouched = chosen(node.cloneNode(true) as HTMLSelectElement);
  if (live.every((selected, index) => selected === untouched[index])) return undefined;
  return {
    keep: (props) => props,
    report() {
      live.forEach((selected, index) => {
        const option = node.options[index];
        if (option) option.selected = selected;
      });
      send(node, 'change');
    },
  };
};
