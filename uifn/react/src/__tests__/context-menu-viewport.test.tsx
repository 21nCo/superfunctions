import React, { act } from 'react';
import { createPortal } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ContextMenu } from '../index';

// jsdom has no layout: every row is ROW tall, the viewport is 640 x 350, and content marked as a
// scrollport is as tall as the viewport leaves for it, like the styled sheet makes it.
const ROW = 40;
const VIEWPORT = { width: 640, height: 350 };
const CAPPED = VIEWPORT.height - 16;
const MARKER = 'data-uifn-context-menu-viewport';
const SHEET = `[${MARKER}] { overflow-y: auto; max-height: 100dvh; padding: 0; } .flyout { position: absolute; right: 100%; } .relative { width: 100%; max-width: 75%; }`;

type Composition = 'render' | 'asChild';
interface MenuOptions {
  readonly rows?: number;
  readonly flyoutClass?: string;
  readonly contentStyle?: React.CSSProperties;
  readonly inlineRefs?: boolean;
  readonly dir?: 'ltr' | 'rtl';
  /** Renders the `render` composition's submenu in the body, outside the menu content. */
  readonly portalStyle?: React.CSSProperties;
}

let root: Root | null = null;
/** Where the mocked menu starts horizontally. */
let menuLeft = 8;
/** How much a transform stretches the mocked menu vertically. */
let menuScale = 1;
/** The width of the mocked submenu triggers; every other box is 200 wide. */
let triggerWidth = 200;
/** How much of the mocked menu's sides its padding takes. */
let menuPadding = 0;
/** How low the mocked rows can shrink, as in a flex column; ROW when they keep their height. */
let minRow = ROW;

const content = () => document.querySelector<HTMLElement>('[aria-label="Project actions"]')!;
const row = (id: string) => content().querySelector<HTMLElement>(`[data-value="${id}"]`)!;
const flyout = () => content().querySelector<HTMLElement>('[role="menu"]')!;
const isRoot = (element: Element) => element.getAttribute('aria-label') === 'Project actions';
const naturalHeight = (element: Element) => element.querySelectorAll(':scope > [data-value]').length * ROW;

function mockLayout() {
  const height = (element: Element) => {
    if (element === document.documentElement) return VIEWPORT.height;
    if (!isRoot(element)) return ROW;
    const own = Number.parseFloat((element as HTMLElement).style.height);
    if (own) return own;
    const capped = element.hasAttribute(MARKER) && getComputedStyle(element).maxHeight !== 'none';
    return capped ? Math.min(CAPPED, naturalHeight(element)) : naturalHeight(element);
  };
  const width = (element: Element) => {
    if (element === document.documentElement) return VIEWPORT.width;
    return element.getAttribute('aria-haspopup') === 'menu' && content()?.contains(element) ? triggerWidth : 200;
  };
  const define = (name: string, get: (this: HTMLElement) => number) => {
    vi.spyOn(HTMLElement.prototype, name as 'offsetHeight', 'get').mockImplementation(get);
  };
  define('offsetHeight', function () { return height(this); });
  define('offsetWidth', function () { return width(this); });
  vi.spyOn(Element.prototype, 'clientHeight', 'get').mockImplementation(function (this: Element) { return height(this); });
  vi.spyOn(Element.prototype, 'clientWidth', 'get').mockImplementation(function (this: Element) { return width(this); });
  vi.spyOn(Element.prototype, 'scrollHeight', 'get').mockImplementation(function (this: Element) {
    return isRoot(this) ? Math.max(height(this), naturalHeight(this) * minRow / ROW) : height(this);
  });
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    // The page starts at the origin, so fixed coordinates are viewport coordinates.
    if (this === document.documentElement || this === document.body) return new DOMRect(0, 0, width(this), height(this));
    const menu = this.closest('[aria-label="Project actions"]');
    const rows = menu ? [...menu.querySelectorAll(':scope > [data-value]')] : [];
    const index = rows.findIndex((entry) => entry === this);
    const scale = menu ? menuScale : 1;
    // Rows start at the side the menu's text starts.
    const rtl = menu && getComputedStyle(menu).direction === 'rtl';
    const inset = !menu || isRoot(this) ? 0 : rtl ? 200 - width(this) - menuPadding : menuPadding;
    return new DOMRect(
      (menu ? menuLeft : 8) + inset,
      index < 0 ? 8 : 8 + (index * ROW - menu!.scrollTop) * scale,
      width(this),
      height(this) * scale,
    );
  });
}

function menuTree(composition: Composition, options: MenuOptions) {
  const { rows = 12, flyoutClass = 'flyout', contentStyle, inlineRefs, dir, portalStyle } = options;
  const ids = Array.from({ length: rows }, (_, index) => `action-${index}`);
  // The first and last rows are disabled; the second-to-last opens the flyout.
  const more = ids.at(-2)!;
  const items = [
    ...ids.map((id, index) => ({ id, disabled: index === 0 || index === rows - 1 })),
    { id: 'nested', parentId: more },
  ];
  const label = { 'aria-label': 'Project actions', style: contentStyle };
  const host = inlineRefs ? { ref: () => undefined } : {};
  const nested = <ContextMenu.Item value="nested">Nested</ContextMenu.Item>;
  // The portaled submenu has no focusable row yet (still loading): focus moving to a row outside
  // the content would dismiss the whole menu.
  const submenu = (
    <ContextMenu.SubmenuContent value={more} className={flyoutClass} style={portalStyle}>
      {portalStyle ? 'Loading' : nested}
    </ContextMenu.SubmenuContent>
  );
  return (
    <ContextMenu defaultOpen items={items} dir={dir}>
      <ContextMenu.Trigger>Project</ContextMenu.Trigger>
      {composition === 'render' ? (
        <ContextMenu.Content {...label} render={({ props }) => (
          <section {...props}>
            {ids.map((id) => id === more
              ? <ContextMenu.SubmenuTrigger key={id} value={id}>{id}</ContextMenu.SubmenuTrigger>
              : <ContextMenu.Item key={id} value={id}>{id}</ContextMenu.Item>)}
            {portalStyle ? createPortal(submenu, document.body) : submenu}
          </section>
        )} />
      ) : (
        <ContextMenu.Content {...label} asChild>
          <ul>
            {ids.map((id) => id === more
              ? <ContextMenu.SubmenuTrigger key={id} value={id} asChild><li {...host}>{id}</li></ContextMenu.SubmenuTrigger>
              : <ContextMenu.Item key={id} value={id} asChild><li {...host}>{id}</li></ContextMenu.Item>)}
            <li><ContextMenu.SubmenuContent value={more} className={flyoutClass}>{nested}</ContextMenu.SubmenuContent></li>
          </ul>
        </ContextMenu.Content>
      )}
    </ContextMenu>
  );
}

/** jsdom has no popovers: records the elements shown in the top layer. */
function mockPopover() {
  const raised = new Set<Element>();
  const { matches } = Element.prototype;
  vi.spyOn(Element.prototype, 'matches').mockImplementation(function (this: Element, selector: string) {
    return selector === ':popover-open' ? raised.has(this) : matches.call(this, selector);
  });
  HTMLElement.prototype.showPopover = function () { raised.add(this); };
  return raised;
}

const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });

async function renderMenu(composition: Composition, options: MenuOptions = {}) {
  const host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(menuTree(composition, options)));
  await settle();
}

async function press(key: string) {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
  await act(async () => { document.activeElement!.dispatchEvent(event); });
  await settle();
  return event;
}

async function hover(id: string) {
  await act(async () => { row(id).dispatchEvent(new MouseEvent('pointermove', { bubbles: true })); });
  await settle();
}

beforeEach(() => {
  menuLeft = 8;
  menuScale = 1;
  triggerWidth = 200;
  menuPadding = 0;
  minRow = ROW;
  mockLayout();
  const style = document.createElement('style');
  style.textContent = SHEET;
  document.head.append(style);
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = '';
  document.head.innerHTML = '';
  document.documentElement.scrollTop = 0;
  vi.restoreAllMocks();
  Reflect.deleteProperty(HTMLElement.prototype, 'showPopover');
});

describe.each(['render', 'asChild'] as const)('long React ContextMenu content composed with %s', (composition) => {
  it('reveals the last and first enabled rows without scrolling the page', async () => {
    document.documentElement.scrollTop = 25;
    await renderMenu(composition);
    expect(document.activeElement).toBe(row('action-1'));
    await press('End');
    expect(document.activeElement).toBe(row('action-10'));
    expect(content().scrollTop).toBe(11 * ROW - CAPPED);
    await press('Home');
    expect(document.activeElement).toBe(row('action-1'));
    expect(content().scrollTop).toBe(ROW);
    expect(document.documentElement.scrollTop).toBe(25);
    expect(document.body.scrollTop).toBe(0);
  });

  it('keeps a repeated End from scrolling the page and reveals the row again', async () => {
    await renderMenu(composition);
    await press('End');
    content().scrollTop = 0;
    const repeated = await press('End');
    expect(repeated.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(row('action-10'));
    expect(content().scrollTop).toBe(11 * ROW - CAPPED);
  });

  it('keeps the scroll position under a hovering pointer', async () => {
    await renderMenu(composition);
    content().scrollTop = 30;
    await hover('action-8');
    expect(document.activeElement).toBe(row('action-8'));
    expect(content().scrollTop).toBe(30);
  });

  it('opens the nested flyout from the keyboard outside the scrollport and focuses its first item', async () => {
    await renderMenu(composition);
    await press('End');
    const { scrollTop } = content();
    await press('ArrowRight');
    expect(flyout().hidden).toBe(false);
    expect(document.activeElement).toBe(row('nested'));
    expect(flyout().style.position).toBe('fixed');
    expect(flyout().style.right).toBe('auto');
    expect(content().scrollTop).toBe(scrollTop);
  });

  it('keeps the rows as direct children of the application element', async () => {
    await renderMenu(composition);
    expect(content().tagName).toBe(composition === 'render' ? 'SECTION' : 'UL');
    expect(content().querySelectorAll(composition === 'render' ? ':scope > [data-value]' : ':scope > li[data-value]')).toHaveLength(12);
    expect(content().hasAttribute(MARKER)).toBe(true);
  });

  it('leaves a menu that fits, and its flyout, to the application', async () => {
    await renderMenu(composition, { rows: 4 });
    await press('End');
    await press('ArrowRight');
    expect(document.activeElement).toBe(row('nested'));
    expect(content().hasAttribute(MARKER)).toBe(false);
    expect(flyout().style.position).toBe('');
  });
});

it('keeps the scroll position when inline refs rebuild the menu binding', async () => {
  await renderMenu('asChild', { inlineRefs: true });
  await act(async () => root!.render(menuTree('asChild', { inlineRefs: true })));
  await press('End');
  expect(content().scrollTop).toBe(11 * ROW - CAPPED);
  await act(async () => root!.render(menuTree('asChild', { inlineRefs: true })));
  await settle();
  expect(content().hasAttribute(MARKER)).toBe(true);
  expect(content().scrollTop).toBe(11 * ROW - CAPPED);
  await hover('action-5');
  expect(content().scrollTop).toBe(11 * ROW - CAPPED);
});

it('leaves an inline submenu in the scrolling list', async () => {
  await renderMenu('render', { flyoutClass: 'inline' });
  await press('End');
  await press('ArrowRight');
  expect(document.activeElement).toBe(row('nested'));
  expect(flyout().style.position).toBe('');
});

it('leaves a submenu rendered outside the content where the application put it', async () => {
  const raised = mockPopover();
  await renderMenu('render', { portalStyle: { position: 'absolute', left: '12px', top: '34px' } });
  const submenu = document.body.querySelector<HTMLElement>(':scope > [role="menu"]')!;
  const position = () => (['position', 'left', 'top', 'right', 'bottom'] as const).map((property) => submenu.style[property]);
  const applied = position();
  await press('End');
  expect(content().scrollTop).toBe(11 * ROW - CAPPED);
  await press('ArrowRight');
  expect(submenu.hidden).toBe(false);
  expect(position()).toEqual(applied);
  expect(submenu.hasAttribute('popover')).toBe(false);
  expect(submenu.hasAttribute('data-uifn-context-menu-flyout')).toBe(false);
  expect(raised.size).toBe(0);
});

describe.each(['render', 'asChild'] as const)('transformed %s content', (composition) => {
  const contentStyle = { transform: 'translateZ(0)' };

  it('scrolls and shows its flyout in the top layer', async () => {
    const raised = mockPopover();
    await renderMenu(composition, { contentStyle });
    expect(content().hasAttribute(MARKER)).toBe(true);
    await press('End');
    expect(document.activeElement).toBe(row('action-10'));
    expect(content().scrollTop).toBe(11 * ROW - CAPPED);
    await press('Home');
    expect(document.activeElement).toBe(row('action-1'));
    expect(content().scrollTop).toBe(ROW);
    expect(raised.size).toBe(0);
    await press('End');
    await press('ArrowRight');
    expect(document.activeElement).toBe(row('nested'));
    expect([...raised]).toEqual([flyout()]);
    expect(flyout().style.position).toBe('fixed');
    // The flyout is raised where it is: it keeps its place in the application's markup.
    expect(flyout().closest('[aria-label="Project actions"]')).toBe(content());
  });

  it('does not scroll where the browser has no top layer for the flyout', async () => {
    await renderMenu(composition, { contentStyle });
    expect(content().hasAttribute(MARKER)).toBe(false);
  });
});

it.each([
  ['keeps its content unclipped', { overflowY: 'visible' }],
  ['clips its content', { overflowY: 'hidden' }],
  ['sets its own height', { overflowY: 'auto', maxHeight: 'none' }],
] as const)('leaves the flyout to an application that %s', async (_, contentStyle) => {
  await renderMenu('render', { contentStyle });
  // Only a menu that scrolls takes the key from the browser.
  expect((await press('End')).defaultPrevented).toBe(false);
  await press('ArrowRight');
  expect(document.activeElement).toBe(row('nested'));
  expect(content().hasAttribute(MARKER)).toBe(false);
  expect(flyout().getAttribute('style') ?? '').toBe('');
});

it('opens a right-to-left flyout on the left', async () => {
  // Room for the flyout on the left, so the side comes from the direction and not from a collision.
  menuLeft = 400;
  await renderMenu('render', { dir: 'rtl' });
  await press('End');
  await press('ArrowLeft');
  expect(document.activeElement).toBe(row('nested'));
  expect(flyout().style.position).toBe('fixed');
  expect(flyout().dataset.side).toBe('left');
  expect(parseFloat(flyout().style.left)).toBeLessThan(menuLeft);
});

it.each([0.75, 1.25])('reveals the last and first enabled rows of a list drawn at %s of its height', async (scale) => {
  mockPopover();
  menuScale = scale;
  await renderMenu('asChild', { contentStyle: { transform: `scaleY(${scale})` } });
  await press('End');
  expect(document.activeElement).toBe(row('action-10'));
  expect(content().scrollTop).toBeCloseTo(11 * ROW - CAPPED);
  await press('Home');
  expect(document.activeElement).toBe(row('action-1'));
  expect(content().scrollTop).toBeCloseTo(ROW);
});

it.each([
  ['ltr', 'ArrowRight', 8, 208],
  ['rtl', 'ArrowLeft', 400, 200],
] as const)('opens a %s flyout beside the menu when its row is narrower', async (dir, key, start, left) => {
  menuLeft = start;
  triggerWidth = 80;
  await renderMenu('render', { dir, contentStyle: { direction: dir } });
  await press('End');
  await press(key);
  expect(document.activeElement).toBe(row('nested'));
  expect(parseFloat(flyout().style.left)).toBe(left);
  // The row still decides the height at which the flyout opens.
  expect(parseFloat(flyout().style.top)).toBe(row('action-10').getBoundingClientRect().top);
});

it('leaves scrolling to an application that gives the list its own height', async () => {
  await renderMenu('render', { contentStyle: { overflowY: 'auto', height: 180 } });
  await press('End');
  expect(document.activeElement).toBe(row('action-10'));
  expect(content().hasAttribute(MARKER)).toBe(false);
  expect(content().scrollTop).toBe(0);
});

it.each([
  ['ltr', 'ArrowRight', 8, 208],
  ['rtl', 'ArrowLeft', 400, 200],
] as const)('opens a %s flyout at the side edge of a menu with wide padding', async (dir, key, start, left) => {
  menuLeft = start;
  menuPadding = 64;
  triggerWidth = 80;
  await renderMenu('render', { dir, contentStyle: { direction: dir, paddingLeft: 64, paddingRight: 64 } });
  await press('End');
  await press(key);
  expect(document.activeElement).toBe(row('nested'));
  expect(parseFloat(flyout().style.left)).toBe(left);
});

it.each([[1.25, '1.25'], [0.75, '']] as const)('caps a list drawn at %s of its height by its drawn size', async (scale, variable) => {
  mockPopover();
  menuScale = scale;
  await renderMenu('asChild', { contentStyle: { transform: `scaleY(${scale})` } });
  expect(content().hasAttribute(MARKER)).toBe(true);
  expect(content().style.getPropertyValue('--uifn-context-menu-viewport-scale')).toBe(variable);
});

it.each([[0, 8], [-4, 4], [24, 8]])('keeps a capped slotted list in bounds with a %spx block-start margin', async (margin, expectedTop) => {
  const measure = vi.mocked(Element.prototype.getBoundingClientRect);
  const measureWithoutMargin = measure.getMockImplementation()!;
  measure.mockImplementation(function (this: Element) {
    const box = measureWithoutMargin.call(this);
    const menu = this.closest<HTMLElement>('[aria-label="Project actions"]');
    if (!menu) return box;
    // The authored margin offsets the fixed positioner and the rows inside it.
    const top = Number.parseFloat(menu.style.top || '8') + margin;
    return new DOMRect(box.x, box.y + top - 8, box.width, box.height);
  });
  await renderMenu('asChild', { contentStyle: { marginBlockStart: `${margin}px` } });
  expect(content().hasAttribute(MARKER)).toBe(true);
  expect(content().getBoundingClientRect().top).toBe(expectedTop);
  expect(content().getBoundingClientRect().bottom).toBe(expectedTop + CAPPED);
  expect(content().style.marginBlockStart).toBe(`${margin}px`);
});

it('keeps percentage sizes of a flyout relative to the menu while it is fixed', async () => {
  // jsdom neither inherits sizes nor resolves percentages; the menu's box is 200 wide.
  const computed = window.getComputedStyle.bind(window);
  vi.spyOn(window, 'getComputedStyle').mockImplementation((element) => {
    const style = computed(element);
    const inherits = (element as HTMLElement).style.width === 'inherit';
    const own = inherits ? computed(element.parentElement!) : style;
    return new Proxy(style, {
      get(_, property) {
        const value = Reflect.get(own, property) as unknown;
        if (typeof value === 'function') return value.bind(own);
        if (!inherits && property === 'width' && String(value).endsWith('%')) return `${Number.parseFloat(String(value)) * 2}px`;
        return property === 'display' ? style.display : value;
      },
    });
  });
  await renderMenu('render', { flyoutClass: 'flyout relative' });
  await press('End');
  await press('ArrowRight');
  expect(flyout().style.position).toBe('fixed');
  expect([flyout().style.width, flyout().style.maxWidth, flyout().style.minWidth]).toEqual(['200px', '150px', '']);
  expect(flyout().childElementCount).toBe(1);
  expect(flyout().nextElementSibling).toBeNull();
});

describe.each(['render', 'asChild'] as const)('%s content whose rows shrink', (composition) => {
  it('stays capped when the rows fit, and through later measurements', async () => {
    minRow = 30;
    await renderMenu(composition, { rows: 10 });
    expect(content().scrollHeight).toBe(content().clientHeight);
    expect(content().offsetHeight).toBe(CAPPED);
    for (let count = 0; count < 3; count += 1) {
      await act(async () => { window.dispatchEvent(new Event('resize')); });
      await settle();
      expect(content().hasAttribute(MARKER)).toBe(true);
    }
    await press('End');
    expect(document.activeElement).toBe(row('action-8'));
    expect(content().scrollTop).toBe(0);
    await press('ArrowRight');
    expect(document.activeElement).toBe(row('nested'));
    expect(flyout().style.position).toBe('fixed');
  });
});

it('does not take the cap off a scrolled menu when it is measured again', async () => {
  await renderMenu('render');
  await press('End');
  // Without its cap the menu has nothing to scroll, so a browser moves it back to the start.
  const { removeAttribute } = Element.prototype;
  vi.spyOn(Element.prototype, 'removeAttribute').mockImplementation(function (this: Element, name) {
    removeAttribute.call(this, name);
    if (name === MARKER) this.scrollTop = 0;
  });
  await act(async () => { window.dispatchEvent(new Event('resize')); });
  await settle();
  expect(content().hasAttribute(MARKER)).toBe(true);
  expect(content().scrollTop).toBe(11 * ROW - CAPPED);
});

it('gives a menu back to the application once its rows fit', async () => {
  await renderMenu('render');
  expect(content().hasAttribute(MARKER)).toBe(true);
  await act(async () => root!.render(menuTree('render', { rows: 4 })));
  await act(async () => { window.dispatchEvent(new Event('resize')); });
  await settle();
  expect(content().hasAttribute(MARKER)).toBe(false);
  expect(content().offsetHeight).toBe(4 * ROW);
});
