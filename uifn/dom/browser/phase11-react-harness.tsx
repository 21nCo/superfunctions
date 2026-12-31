import React from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Accordion, Combobox, ContextMenu, Dialog, Menu, RatingGroup, Select, Slider } from '@uifn/react';

interface Phase11State {
  readonly accordionChanges: number;
  readonly accordionOpen: boolean;
  readonly sliderValue: number;
  readonly dialogOpen: boolean;
  readonly portalInBody: boolean;
  readonly rating: string | null;
  readonly warnings: readonly string[];
}

const warnings: string[] = [];
const originalError = console.error.bind(console);
const originalWarn = console.warn.bind(console);
console.error = (...args) => { warnings.push(args.map(String).join(' ')); originalError(...args); };
console.warn = (...args) => { warnings.push(args.map(String).join(' ')); originalWarn(...args); };
let root: Root | null = null;
let accordionChanges = 0;
let sliderValue = 25;

function App() {
  const [value, setValue] = React.useState<readonly string[]>([]);
  return (
    <React.StrictMode>
      <Accordion value={value} onValueChange={(next) => {
        accordionChanges += 1;
        React.startTransition(() => setValue(next));
      }}>
        <Accordion.Item value="account">
          <Accordion.Header value="account">
            <Accordion.Trigger value="account" data-phase11-accordion-trigger>Account</Accordion.Trigger>
          </Accordion.Header>
          <Accordion.Content value="account">Account details</Accordion.Content>
        </Accordion.Item>
      </Accordion>

      <Dialog defaultOpen>
        <Dialog.Trigger data-phase11-dialog-trigger>Open dialog</Dialog.Trigger>
        <Dialog.Portal data-phase11-portal>
          <Dialog.Backdrop />
          <Dialog.Positioner>
            <Dialog.Content>
              <Dialog.Title>Production dialog</Dialog.Title>
              <Dialog.Description>Shared DOM focus and layer behavior</Dialog.Description>
              <Dialog.Close>Close dialog</Dialog.Close>
            </Dialog.Content>
          </Dialog.Positioner>
        </Dialog.Portal>
      </Dialog>

      <Slider defaultValue={[25]} onValueChange={(next) => { sliderValue = next[0] ?? 0; }}>
        <Slider.Control data-phase11-slider style={{ width: 240, height: 32 }}>
          <Slider.Track><Slider.Range /></Slider.Track>
          <Slider.Thumb value={0} />
        </Slider.Control>
      </Slider>

      <form id="phase11-form">
        <RatingGroup defaultValue={2} name="rating">
          <RatingGroup.Item value={2}>Two</RatingGroup.Item>
          <RatingGroup.Item value={4}>Four</RatingGroup.Item>
          <RatingGroup.HiddenInput />
        </RatingGroup>
      </form>
    </React.StrictMode>
  );
}

function state(): Phase11State {
  return Object.freeze({
    accordionChanges,
    accordionOpen: document.querySelector('[data-phase11-accordion-trigger]')?.getAttribute('aria-expanded') === 'true',
    sliderValue,
    dialogOpen: document.querySelector('[role="dialog"]')?.getAttribute('data-state') === 'open',
    portalInBody: document.querySelector('[data-phase11-portal]')?.parentElement === document.body,
    rating: document.querySelector<HTMLInputElement>('input[name="rating"]')?.value ?? null,
    warnings: Object.freeze([...warnings]),
  });
}

function setup(): DOMRect {
  warnings.length = 0;
  accordionChanges = 0;
  sliderValue = 25;
  const fixture = document.createElement('div');
  fixture.id = 'phase11-react-root';
  document.body.append(fixture);
  root = createRoot(fixture, {
    onRecoverableError(error) { warnings.push(`recoverable:${String(error)}`); },
  });
  root.render(<App />);
  return document.querySelector('[data-phase11-slider]')?.getBoundingClientRect() ?? new DOMRect();
}

function setupCustomContextMenu(composition: 'render' | 'asChild'): void {
  warnings.length = 0;
  const fixture = document.createElement('div');
  fixture.id = 'phase11-react-root';
  document.body.append(fixture);
  root = createRoot(fixture);
  const items = [{ id: 'copy' }, { id: 'rename' }];
  // Styled wrappers pass these same attributes to the React content part.
  const styled = { 'data-uifn-component': 'context-menu', 'data-uifn-part': 'content' };
  root.render(
    <ContextMenu defaultOpen items={items} style={{ position: 'fixed', left: 24, top: 24 }}>
      <ContextMenu.Trigger>Project</ContextMenu.Trigger>
      {composition === 'render' ? (
        <ContextMenu.Content {...styled} aria-label="Project actions" render={({ props }) => (
          <section {...props}>
            <ContextMenu.Item value="copy">Copy</ContextMenu.Item>
            <ContextMenu.Item value="rename">Rename</ContextMenu.Item>
          </section>
        )} />
      ) : (
        <ContextMenu.Content {...styled} aria-label="Project actions" asChild>
          <ul>
            <ContextMenu.Item value="copy" asChild><li>Copy</li></ContextMenu.Item>
            <ContextMenu.Item value="rename" asChild><li>Rename</li></ContextMenu.Item>
          </ul>
        </ContextMenu.Content>
      )}
    </ContextMenu>,
  );
}

// A menu taller than a short viewport, with an absolute flyout the application places itself.
function setupLongContextMenu(composition: 'render' | 'asChild', style?: React.CSSProperties, triggerStyle?: React.CSSProperties, flyoutStyle?: React.CSSProperties, flyoutRows = 0): void {
  warnings.length = 0;
  const fixture = document.createElement('div');
  fixture.id = 'phase11-react-root';
  fixture.style.minHeight = '2000px';
  document.body.append(fixture);
  root = createRoot(fixture);
  const ids = Array.from({ length: 14 }, (_, index) => `action-${index}`);
  const destinations = Array.from({ length: flyoutRows }, (_, index) => `Destination ${index + 1}`);
  const items = [
    ...ids.map((id, index) => ({ id, disabled: index === 0 || index === 13 })),
    ...destinations.map((id) => ({ id, parentId: 'action-12' })),
    { id: 'archive', parentId: 'action-12' },
  ];
  const styled = (part: string) => ({ 'data-uifn-component': 'context-menu', 'data-uifn-part': part });
  const flyout = (
    <ContextMenu.SubmenuContent {...styled('submenuContent')} value="action-12" style={{ position: 'absolute', insetInlineStart: '100%', top: 0, ...flyoutStyle }}>
      {destinations.map((id) => <ContextMenu.Item key={id} {...styled('item')} value={id}>{id}</ContextMenu.Item>)}
      <ContextMenu.Item {...styled('item')} value="archive" onClick={() => { document.body.dataset.archived = 'true'; }}>Archive</ContextMenu.Item>
    </ContextMenu.SubmenuContent>
  );
  root.render(
    <ContextMenu defaultOpen items={items} style={{ position: 'fixed', left: 24, top: 24 }}>
      <ContextMenu.Trigger>Project</ContextMenu.Trigger>
      {composition === 'render' ? (
        <ContextMenu.Content {...styled('content')} aria-label="Project actions" style={style} render={({ props }) => (
          <section {...props}>
            {ids.map((id) => id === 'action-12'
              ? <ContextMenu.SubmenuTrigger key={id} {...styled('submenuTrigger')} value={id} style={triggerStyle}>{id}</ContextMenu.SubmenuTrigger>
              : <ContextMenu.Item key={id} {...styled('item')} value={id}>{id}</ContextMenu.Item>)}
            {flyout}
          </section>
        )} />
      ) : (
        <ContextMenu.Content {...styled('content')} aria-label="Project actions" style={style} asChild>
          <ul>
            {ids.map((id) => id === 'action-12'
              ? <ContextMenu.SubmenuTrigger key={id} {...styled('submenuTrigger')} value={id} style={triggerStyle} asChild><li>{id}</li></ContextMenu.SubmenuTrigger>
              : <ContextMenu.Item key={id} {...styled('item')} value={id} asChild><li>{id}</li></ContextMenu.Item>)}
            <li role="none">{flyout}</li>
          </ul>
        </ContextMenu.Content>
      )}
    </ContextMenu>,
  );
}

// Styled wrappers set these attributes; the popup portal moves the content to body, out of the
// sized root and the compact ancestor.
function setupSizedPopup(component: string): void {
  warnings.length = 0;
  const fixture = document.createElement('div');
  fixture.id = 'phase11-react-root';
  document.body.append(fixture);
  root = createRoot(fixture);
  const styled = (component: string, part: string) => ({ 'data-uifn-component': component, 'data-uifn-part': part });
  const items = [{ value: 'alpha', label: 'Alpha' }];
  root.render(
    <div data-uifn-density="compact">
      {component === 'select' && (
        <Select defaultOpen defaultValue="alpha" items={items} {...styled('select', 'root')} data-uifn-size="lg">
          <Select.Trigger {...styled('select', 'trigger')} aria-label="Sized select"><Select.ValueText /></Select.Trigger>
          <Select.Content {...styled('select', 'content')} aria-label="Select options">
            <Select.Item value="alpha" {...styled('select', 'item')}>Alpha</Select.Item>
          </Select.Content>
        </Select>
      )}
      {(component === 'combobox' || component === 'combobox-inline') && (
        <Combobox defaultOpen items={items} {...styled('combobox', 'root')} data-uifn-size="lg">
          <Combobox.Input aria-label="Sized combobox" />
          {component === 'combobox' && <Combobox.Trigger>Show options</Combobox.Trigger>}
          <Combobox.Content {...styled('combobox', 'content')} aria-label="Combobox options">
            <Combobox.Item value="alpha" {...styled('combobox', 'item')}>Alpha</Combobox.Item>
          </Combobox.Content>
        </Combobox>
      )}
      {component === 'menu' && (
        <Menu defaultOpen {...styled('menu', 'root')} data-uifn-size="lg">
          <Menu.Trigger>Actions</Menu.Trigger>
          <Menu.Content {...styled('menu', 'content')} aria-label="Menu actions">
            <Menu.Item value="alpha" {...styled('menu', 'item')}>Alpha</Menu.Item>
          </Menu.Content>
        </Menu>
      )}
      {component === 'context-menu' && (
        <ContextMenu defaultOpen items={[{ id: 'alpha' }]} {...styled('context-menu', 'root')} data-uifn-size="lg">
          <ContextMenu.Trigger>Project</ContextMenu.Trigger>
          <ContextMenu.Content {...styled('context-menu', 'content')} aria-label="Context actions">
            <ContextMenu.Item value="alpha" {...styled('context-menu', 'item')}>Alpha</ContextMenu.Item>
          </ContextMenu.Content>
        </ContextMenu>
      )}
    </div>,
  );
}

function finish() {
  const behavior = state();
  root?.unmount();
  root = null;
  document.querySelector('#phase11-react-root')?.remove();
  document.querySelector('[data-phase11-portal]')?.remove();
  return Object.freeze({ ...behavior, warnings: Object.freeze([...warnings]) });
}

declare global {
  interface Window {
    __UIFN_PHASE11_REACT__: {
      setup(): DOMRect;
      setupCustomContextMenu(composition: 'render' | 'asChild'): void;
      setupLongContextMenu: typeof setupLongContextMenu;
      setupSizedPopup(component: string): void;
      state(): Phase11State;
      finish(): Phase11State;
    };
  }
}

window.__UIFN_PHASE11_REACT__ = { setup, setupCustomContextMenu, setupLongContextMenu, setupSizedPopup, state, finish };
