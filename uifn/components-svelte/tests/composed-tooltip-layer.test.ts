// @vitest-environment jsdom
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { serverContainer, useSsrHarness } from '../../svelte/tests/ssr-support';
import { settle } from '../../svelte/tests/typing-support';
import TooltipLayer from '../src/composed/TooltipLayer.svelte';

afterEach(() => {
  cleanup();
  document.body.replaceChildren();
  vi.useRealTimers();
});

function button(text: string) {
  const node = document.createElement('button');
  node.dataset.uifnTip = text;
  document.body.append(node);
  return node;
}

const tooltip = () => screen.getByRole('tooltip');
const closed = () => expect(document.querySelector('[role="tooltip"]')).toBeNull();
const hover = (node: Element) => fireEvent.pointerOver(node, { pointerType: 'mouse' });
const escape = () => fireEvent.keyDown(document, { key: 'Escape' });

describe('composed TooltipLayer', () => {
  it('describes the light DOM trigger when the tooltip is in a shadow root', async () => {
    const host = document.body.appendChild(document.createElement('div'));
    const container = host.attachShadow({ mode: 'open' });
    const { unmount } = render(TooltipLayer, { openDelay: 0, container });
    const control = button('Copy this link');
    await hover(control);
    await settle();
    expect(container.querySelector('[role="tooltip"]')?.textContent).toContain('Copy this link');
    expect(screen.getByRole('button', { description: 'Copy this link' })).toBe(control);
    unmount();
    expect(control.hasAttribute('aria-describedby')).toBe(false);
  });

  it('delays hover, allows crossing onto the bubble and skips the delay only for nearby visits', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    render(TooltipLayer);
    const first = button('First');
    const second = button('Second');
    const advance = async (ms: number) => {
      await vi.advanceTimersByTimeAsync(ms);
      await settle();
    };
    await hover(first);
    await advance(699);
    closed();
    await advance(1);
    const bubble = tooltip();
    await fireEvent.pointerOut(first);
    await hover(bubble);
    await advance(500);
    expect(tooltip()).toBe(bubble);
    await fireEvent.pointerOut(bubble);
    await hover(second);
    expect(tooltip()).toBe(bubble);
    expect(tooltip().textContent).toContain('Second');
    expect(first.hasAttribute('aria-describedby')).toBe(false);
    await fireEvent.pointerOut(second);
    await advance(299);
    closed();
    await hover(first);
    expect(tooltip().textContent).toContain('First');
    await fireEvent.pointerOut(first);
    await advance(301);
    await hover(second);
    closed();
    await escape();
    await advance(700);
    closed();
  });

  it('reads late anchors, plain text, shortcut and placement changes, and forwards the recipe and container', async () => {
    const host = document.createElement('section');
    document.body.append(host);
    render(TooltipLayer, { openDelay: 0, container: host, side: 'right', class: 'hint', size: 'sm', density: 'compact', variant: 'outline' });
    const control = button('<strong>Help</strong>');
    const child = control.appendChild(document.createElement('span'));
    control.dataset.uifnTipKeys = '<i>K</i>';
    await hover(child);
    expect(host.contains(tooltip())).toBe(true);
    expect(tooltip().querySelector('strong, i')).toBeNull();
    expect(tooltip().textContent).toContain('<strong>Help</strong>');
    expect(tooltip().querySelector('kbd')?.textContent).toBe('<i>K</i>');
    expect(tooltip().classList.contains('hint')).toBe(true);
    expect(tooltip().dataset).toMatchObject({ placement: 'right', uifnSize: 'sm', uifnDensity: 'compact', uifnVariant: 'outline' });
    control.dataset.uifnTip = 'Updated';
    control.dataset.uifnTipSide = 'top';
    delete control.dataset.uifnTipKeys;
    await settle();
    expect(tooltip().dataset.placement).toBe('top');
    expect(tooltip().querySelector('kbd')).toBeNull();
    expect(tooltip().textContent?.trim()).toBe('Updated');
    expect(control.getAttribute('aria-describedby')).toBe(tooltip().id);
    delete control.dataset.uifnTip;
    await settle();
    closed();
  });

  it('preserves the latest app description, including writes in the task that closes the tip', async () => {
    render(TooltipLayer, { openDelay: 0 });
    const control = button('Save');
    control.setAttribute('aria-describedby', 'help details');
    await hover(control);
    const id = tooltip().id;
    const description = () => control.getAttribute('aria-describedby');
    expect(description()).toBe('help details ' + id);
    control.setAttribute('aria-describedby', 'replacement');
    await settle();
    expect(description()).toBe('replacement ' + id);
    control.setAttribute('aria-describedby', description() + ' extra');
    await escape();
    closed();
    expect(description()).toBe('replacement extra');
  });

  it.each(['remove', 'hidden', 'display', 'visibility'])('closes when the app hides or removes an ancestor (%s)', async (change) => {
    render(TooltipLayer, { openDelay: 0 });
    const wrapper = document.body.appendChild(document.createElement('div'));
    const control = wrapper.appendChild(button('Disabled'));
    control.disabled = true;
    control.setAttribute('aria-describedby', '');
    await hover(control);
    expect(control.getAttribute('aria-describedby')).toBe(tooltip().id);
    if (change === 'remove') wrapper.remove();
    else if (change === 'hidden') wrapper.hidden = true;
    else if (change === 'display') wrapper.style.display = 'none';
    else wrapper.style.visibility = 'hidden';
    await settle();
    closed();
    expect(control.getAttribute('aria-describedby')).toBe('');
  });

  it('ignores touch and shadow triggers and takes keyboard focus immediately', async () => {
    render(TooltipLayer, { openDelay: 0 });
    const control = button('Keyboard');
    const shadow = document.body.appendChild(document.createElement('div')).attachShadow({ mode: 'open' });
    await hover(shadow.appendChild(button('Inner')));
    closed();
    await fireEvent.pointerOver(control, { pointerType: 'touch' });
    closed();
    await fireEvent.pointerDown(control, { pointerType: 'touch' });
    control.focus();
    await settle();
    closed();
    control.blur();
    await fireEvent.keyDown(document, { key: 'Tab' });
    control.focus();
    await settle();
    expect(tooltip().textContent).toContain('Keyboard');
    control.blur();
    await settle();
    closed();
  });

  it('ignores a second layer and releases the document, description and popup on unmount', async () => {
    const first = render(TooltipLayer, { openDelay: 0, class: 'first' });
    render(TooltipLayer, { openDelay: 0, class: 'second' });
    const control = button('Shared');
    await hover(control);
    expect(tooltip().classList.contains('first')).toBe(true);
    first.unmount();
    expect(control.hasAttribute('aria-describedby')).toBe(false);
    await hover(button('Ignored'));
    closed();
    render(TooltipLayer, { openDelay: 0 });
    await hover(button('Next'));
    expect(tooltip().textContent).toContain('Next');
  });
});

describe('server-rendered TooltipLayer', () => {
  const entry = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures/tooltip-layer-ssr-entry.ts');
  const { renderSsr, hydrateStrict } = useSsrHarness(entry, 'renderLayer', TooltipLayer);

  it('has no layout box or text and delegates after hydration', async () => {
    const container = serverContainer(renderSsr({}));
    expect(container.childElementCount).toBe(0);
    expect(container.textContent).toBe('');
    const { assertQuiet } = hydrateStrict(container, { openDelay: 0 });
    await settle();
    await hover(button('Hydrated'));
    expect(tooltip().textContent).toContain('Hydrated');
    assertQuiet();
  });
});
