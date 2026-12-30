interface MenuItemSelectEvent {
  readonly type: 'select';
  readonly value: string;
  readonly defaultPrevented: boolean;
  preventDefault(): void;
}

interface MenuSelectProps {
  readonly closeOnSelect?: boolean;
  readonly onItemSelect?: (event: MenuItemSelectEvent) => void;
}

export const MENU_SELECT_PRIMITIVES = ['Menu', 'ContextMenu', 'Menubar'] as const;
export type MenuSelectPrimitive = (typeof MENU_SELECT_PRIMITIVES)[number];

/** What a framework's harness renders: the root's inputs and each item's own `onSelect`, by item value. */
export interface MenuSelectView {
  readonly root: MenuSelectProps;
  readonly onSelect: Readonly<Record<string, ((event: MenuItemSelectEvent) => void) | undefined>>;
}

/** Every item but the submenu trigger `share` renders as the primitive's `Item`; `email` is inside its submenu. */
export const MENU_SELECT_ITEMS = [
  { id: 'copy' },
  { id: 'paste' },
  { id: 'locked', disabled: true },
  { id: 'share' },
  { id: 'email', parentId: 'share' },
] as const;
/** Menubar's items belong to its `file` menu. */
export const MENUBAR_SELECT_ITEMS = [{ id: 'file' }, ...MENU_SELECT_ITEMS.map((item) => ({ parentId: 'file', ...item }))];

export interface MenuSelectHarness {
  /** Renders the closed menu into the document. */
  mount(primitive: MenuSelectPrimitive, view: MenuSelectView): Promise<void>;
  /** Renders the mounted menu again with another view. */
  update(view: MenuSelectView): Promise<void>;
  /** Runs a DOM interaction and waits until the framework has rendered its result. */
  act(interaction: () => void): Promise<void>;
  unmount(): Promise<void>;
}

interface TestApi {
  afterEach(callback: () => Promise<void>): void;
  describe: {
    each<T>(cases: readonly T[]): (
      name: string,
      callback: (...args: T extends readonly unknown[] ? T : [T]) => void,
    ) => void;
  };
  expect(actual: unknown): {
    toBe(expected: boolean): void;
    toEqual(expected: readonly (string | boolean)[]): void;
    toHaveLength(length: number): void;
    toHaveBeenCalledOnce(): void;
  };
  it(name: string, callback: () => Promise<void>): void;
  vi: { fn(): () => void };
}

function element(selector: string): HTMLElement {
  const found = document.querySelector<HTMLElement>(selector);
  if (!found) throw new Error(`${selector} is not rendered`);
  return found;
}

const item = (value: string) => element(`[role="menuitem"][data-value="${value}"]`);
const open = (primitive: MenuSelectPrimitive) => {
  const trigger = element('[aria-haspopup="menu"]');
  if (primitive === 'ContextMenu') trigger.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
  else trigger.click();
};
const isOpen = () => !item('copy').closest<HTMLElement>('[role="menu"]')!.hidden;

function press(value: string, key: string): void {
  // The pointer moves the highlight, which the key acts on, to items and submenu triggers alike.
  item(value).dispatchEvent(new Event('pointermove', { bubbles: true }));
  item(value).focus();
  item(value).dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
}

const ACTIVATIONS: ReadonlyArray<readonly [string, (value: string) => void]> = [
  ['click', (value) => item(value).click()],
  ['Enter', (value) => press(value, 'Enter')],
  ['Space', (value) => press(value, ' ')],
];

/** The core select cases, run through one adapter's public components. */
export function runMenuSelectCases(
  framework: string,
  harness: MenuSelectHarness,
  { afterEach, describe, expect, it, vi }: TestApi,
): void {
  describe.each([...MENU_SELECT_PRIMITIVES])(`${framework} %s item onSelect`, (primitive) => {
    afterEach(() => harness.unmount());

    async function setup(root: MenuSelectProps = {}, copy?: (event: MenuItemSelectEvent) => void) {
      const calls: string[] = [];
      const record = (name: string, then?: (event: MenuItemSelectEvent) => void) => (event: MenuItemSelectEvent) => {
        calls.push(`${name}:${event.type}:${event.value}`);
        then?.(event);
      };
      const view: MenuSelectView = {
        root: { ...root, onItemSelect: record('root', root.onItemSelect) },
        onSelect: { copy: record('copy', copy), paste: record('paste'), locked: record('locked'), email: record('email') },
      };
      await harness.mount(primitive, view);
      await harness.act(() => open(primitive));
      expect(isOpen()).toBe(true);
      return { calls, view };
    }

    describe.each(ACTIVATIONS)('by %s', (_name, activate) => {
      it('runs the chosen item\'s handler once while the menu is open, then the root\'s, then closes', async () => {
        const openDuringSelect: boolean[] = [];
        const { calls } = await setup({}, () => openDuringSelect.push(isOpen()));
        await harness.act(() => activate('copy'));
        expect(calls).toEqual(['copy:select:copy', 'root:select:copy']);
        expect(openDuringSelect).toEqual([true]);
        expect(isOpen()).toBe(false);
      });

      it('stays open when the item prevents the event, which the root sees', async () => {
        const prevented: boolean[] = [];
        const { calls } = await setup(
          { onItemSelect: (event) => prevented.push(event.defaultPrevented) },
          (event) => event.preventDefault(),
        );
        await harness.act(() => activate('copy'));
        expect(calls).toHaveLength(2);
        expect(prevented).toEqual([true]);
        expect(isOpen()).toBe(true);
      });

      it('stays open with closeOnSelect false and runs once per activation', async () => {
        const { calls } = await setup({ closeOnSelect: false });
        await harness.act(() => activate('copy'));
        await harness.act(() => activate('paste'));
        expect(calls.filter((call) => !call.startsWith('root'))).toEqual(['copy:select:copy', 'paste:select:paste']);
        expect(isOpen()).toBe(true);
      });

      it('runs for an item inside a submenu', async () => {
        const { calls } = await setup();
        await harness.act(() => item('share').click());
        await harness.act(() => activate('email'));
        expect(calls).toEqual(['email:select:email', 'root:select:email']);
        expect(isOpen()).toBe(false);
      });

      it('runs nothing for a submenu trigger', async () => {
        const { calls } = await setup();
        await harness.act(() => activate('share'));
        expect(item('email').closest<HTMLElement>('[role="menu"]')!.hidden).toBe(false);
        expect(calls).toEqual([]);
      });
    });

    it('runs nothing for a disabled item', async () => {
      const { calls } = await setup();
      await harness.act(() => item('locked').click());
      expect(calls).toEqual([]);
      expect(isOpen()).toBe(true);
    });

    it('ignores the DOM event of the same name, which reports selected text', async () => {
      const { calls } = await setup();
      await harness.act(() => item('copy').dispatchEvent(new Event('select', { bubbles: true })));
      expect(calls).toEqual([]);
    });

    it('follows changed handlers and closeOnSelect', async () => {
      const { calls, view } = await setup({ closeOnSelect: false });
      const next = vi.fn();
      await harness.update({ root: { closeOnSelect: false }, onSelect: { ...view.onSelect, copy: next } });
      await harness.act(() => item('copy').click());
      expect(next).toHaveBeenCalledOnce();
      await harness.update({ root: { closeOnSelect: true }, onSelect: {} });
      await harness.act(() => item('copy').click());
      expect(next).toHaveBeenCalledOnce();
      expect(calls).toEqual([]);
      expect(isOpen()).toBe(false);
    });
  });
}
