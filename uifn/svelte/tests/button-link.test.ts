import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import ts from 'typescript';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ButtonLinkHarness from './fixtures/ButtonLinkHarness.svelte';
import { serverContainer, useSsrHarness } from './ssr-support';

const { renderSsr, hydrateStrict } = useSsrHarness('/tests/button-link-ssr-entry.ts', 'renderButtonLinkSsr', ButtonLinkHarness);

afterEach(() => cleanup());

const root = (container: ParentNode) => container.querySelector<HTMLElement>('[data-uifn-part="root"], a, button')!;
/** The element and its attributes, without the generated id. */
const shape = (container: ParentNode) => {
  const { id: _id, ...attributes } = Object.fromEntries([...root(container).attributes].map(({ name, value }) => [name, value]));
  return { tag: root(container).localName, attributes };
};
const link = { href: '/x', target: '_blank', rel: 'noopener', download: 'x.pdf', hreflang: 'de' };

describe.each([{ rendered: false }, { rendered: true }])('a Button with href (%j)', (how) => {
  it('is a link without the button-only attributes, on the server and in the browser', () => {
    const props = { ...how, ...link };
    const expected = {
      tag: 'a',
      attributes: { ...link, 'data-state': 'idle', 'data-scope': 'button', 'data-part': 'root' },
    };
    const container = serverContainer(renderSsr(props));
    expect(shape(container)).toEqual(expected);
    const { assertQuiet } = hydrateStrict(container, props);
    expect(shape(container)).toEqual(expected);
    assertQuiet();
    expect(shape(render(ButtonLinkHarness, { props }).container)).toEqual(expected);
  });

  it.each([{ disabled: true }, { loading: true }])('cannot be followed when %j', async (off) => {
    const onclick = vi.fn();
    // The app's own attributes do not make a disabled link reachable.
    const props = { ...how, href: '/x', onclick, 'on:click': onclick };
    const own = { tabindex: 0, role: 'button', 'aria-disabled': false };
    expect(shape(serverContainer(renderSsr({ ...props, ...off }))).attributes).not.toHaveProperty('href');
    const { container, rerender } = render(ButtonLinkHarness, { props });
    expect(root(container).getAttribute('href')).toBe('/x');
    await rerender({ ...props, ...own, ...off });
    expect(shape(container).attributes).toMatchObject({ 'aria-disabled': 'true', role: 'link', tabindex: '-1' });
    expect(root(container).hasAttribute('href')).toBe(false);
    await userEvent.tab();
    expect(document.activeElement).toBe(document.body);
    await fireEvent.click(root(container));
    expect(onclick).not.toHaveBeenCalled();

    await rerender({ ...props, disabled: false, loading: false, tabindex: undefined, role: undefined, 'aria-disabled': undefined });
    expect(shape(container)).toEqual({
      tag: 'a',
      attributes: { href: '/x', 'data-state': 'idle', 'data-scope': 'button', 'data-part': 'root' },
    });
    root(container).addEventListener('click', (event) => event.preventDefault());
    await fireEvent.click(root(container));
    expect(onclick).toHaveBeenCalled();
  });
});

it.each([[true, ''], ['', ''], [false, null]])('writes download={%j} as HTML does', (download, written) => {
  const props = { href: '/x', download };
  expect(root(serverContainer(renderSsr(props))).getAttribute('download')).toBe(written);
  expect(root(render(ButtonLinkHarness, { props }).container).getAttribute('download')).toBe(written);
});

describe('a Button without href', () => {
  it('renders the same button as before', () => {
    const button = {
      type: 'button', 'aria-busy': 'false', 'aria-disabled': 'false', 'data-state': 'idle',
      'data-scope': 'button', 'data-part': 'root',
    };
    expect(shape(serverContainer(renderSsr({})))).toEqual({ tag: 'button', attributes: button });
    expect(shape(render(ButtonLinkHarness, { props: { href: undefined } }).container)).toEqual({ tag: 'button', attributes: button });
  });

  it('becomes a link when it gets an href, and a button again when that goes', async () => {
    const { container, rerender } = render(ButtonLinkHarness, { props: { type: 'submit' } });
    await rerender({ href: '/x' });
    expect(shape(container)).toEqual({
      tag: 'a',
      attributes: { href: '/x', 'data-state': 'idle', 'data-scope': 'button', 'data-part': 'root' },
    });
    await rerender({ href: undefined });
    expect(shape(container)).toMatchObject({ tag: 'button', attributes: { type: 'submit' } });
  });
});

it('has types that keep link and button props apart', () => {
  const fixture = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures/button-link-types.ts');
  const program = ts.createProgram([fixture], {
    module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, target: ts.ScriptTarget.ES2022,
    strict: true, noEmit: true, skipLibCheck: true, types: [],
  });
  const problems = program.getSemanticDiagnostics(program.getSourceFile(fixture));
  expect(problems.map(({ messageText }) => ts.flattenDiagnosticMessageText(messageText, '\n'))).toEqual([]);
}, 60_000);
