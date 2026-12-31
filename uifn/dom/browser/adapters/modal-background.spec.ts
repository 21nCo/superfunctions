import { expect, test, type Locator, type Page } from '@playwright/test';
import { ADAPTER_FRAMEWORKS, mountAdapterScenario, unmountAdapterScenario, type AdapterFramework } from './scenario';

type Place = 'siblings' | 'nonempty' | 'popup shadow' | 'shared shadow' | 'dialog shadow';
type Kind = 'select' | 'input' | 'trigger';
type Container = ShadowRoot | HTMLElement;

declare global {
  interface Window {
    __UIFN_MODAL__: {
      container?: Container;
      environment?: { capabilities: { portalContainer: Container } };
      popup: Container;
      kind: Kind;
    };
  }
}

// The application owns these targets outside the framework's render root.
// Its background button has no backdrop in front of it.
async function openDialog(page: Page, framework: AdapterFramework, place: Place, defaults: boolean, ios?: Kind) {
  await page.addInitScript(({ place, defaults, ios }) => {
    if (ios) Object.defineProperty(navigator, 'platform', { value: 'iPhone' });
    const app = document.createElement('section');
    if (ios) app.style.minBlockSize = '200vh';
    const beside = app.appendChild(document.createElement('button'));
    beside.id = 'beside';
    beside.textContent = 'Behind the dialog';
    beside.setAttribute('aria-hidden', 'false');
    beside.style.setProperty('pointer-events', 'auto', 'important');
    beside.onclick = () => { beside.textContent = 'Clicked'; };
    const parent = place === 'shared shadow'
      ? app.appendChild(document.createElement('div')).attachShadow({ mode: 'open' }) : app;
    const dialogHost = parent.appendChild(document.createElement('div'));
    const target = place === 'dialog shadow' ? dialogHost.attachShadow({ mode: 'open' }) : dialogHost;
    const popupHost = parent.appendChild(document.createElement('div'));
    popupHost.id = 'popup-host';
    const popup = place === 'popup shadow' ? popupHost.attachShadow({ mode: 'open' }) : popupHost;
    if (place !== 'siblings') {
      const existing = popup.appendChild(document.createElement('button'));
      existing.id = 'existing';
      existing.textContent = 'Existing content';
    }
    window.__UIFN_MODAL__ = {
      ...(defaults ? { environment: { capabilities: { portalContainer: target } } } : { container: target }),
      kind: ios ?? 'select',
      popup,
    };
    document.addEventListener('DOMContentLoaded', () => {
      const root = document.getElementById('scenario-root')!;
      root.before(app);
      app.prepend(root);
    }, { once: true });
  }, { place, defaults, ios });
  await mountAdapterScenario(page, framework, 'modal-background');
  const trigger = page.getByRole('button', { name: 'Open dialog' });
  await trigger.focus();
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Choices' });
  await expect(dialog).toBeVisible();
  expect(await dialog.evaluate((node) => {
    const { container, environment } = window.__UIFN_MODAL__;
    return node.parentNode?.parentNode === (container ?? environment?.capabilities.portalContainer);
  })).toBe(true);
  return dialog;
}

async function expectFocus(control: Locator) {
  await expect.poll(() => control.evaluate((node) =>
    (node.getRootNode() as Document | ShadowRoot).activeElement === node)).toBe(true);
}

async function openList(page: Page, dialog: Locator, kind: Kind) {
  await dialog.getByRole('button', { name: 'Load choices' }).click();
  const choice = dialog.getByRole('combobox', { name: 'Choice' });
  if (kind === 'input') await choice.fill('Option');
  else if (kind === 'trigger') await dialog.getByRole('button', { name: 'Show choices' }).click();
  else await choice.click();
  const list = page.getByRole('listbox');
  await expect(list).toBeVisible();
  await expect(list).toHaveAttribute('data-uifn-positioned', 'true');
  expect(await list.evaluate((node) => node.parentNode === window.__UIFN_MODAL__.popup)).toBe(true);
  return list;
}

for (const framework of ADAPTER_FRAMEWORKS) {
  for (const defaults of [false, true]) {
    for (const place of ['siblings', 'nonempty', 'popup shadow', 'shared shadow', 'dialog shadow'] as const) {
      test(`${framework} dialog via ${defaults ? 'portalContainer' : 'container'} with ${place}`, async ({ page }) => {
        const dialog = await openDialog(page, framework, place, defaults);
        const load = dialog.getByRole('button', { name: 'Load choices' });
        const close = dialog.getByRole('button', { name: /close dialog/i });
        await expectFocus(load);
        await page.keyboard.press('Shift+Tab');
        await expectFocus(close);
        await page.keyboard.press('Tab');
        await expectFocus(load);

        const beside = page.locator('#beside');
        await expect(beside).toHaveJSProperty('inert', true);
        await expect(beside).toHaveAttribute('aria-hidden', 'true');
        await expect(beside).toHaveCSS('pointer-events', 'none');
        await beside.evaluate((button) => button.focus());
        await expectFocus(load);
        await expect(page.locator('#popup-host')).toHaveJSProperty('inert', true);

        const list = await openList(page, dialog, 'select');
        if (place !== 'siblings') await expect(page.locator('#existing')).toHaveJSProperty('inert', true);
        await list.getByRole('option', { name: 'Option 2', exact: true }).click();
        await expect(dialog.getByRole('combobox')).toContainText('Option 2');
        await expect(page.locator('#popup-host')).toHaveJSProperty('inert', true);

        const box = (await beside.boundingBox())!;
        await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
        expect(await beside.evaluate((node) => node.matches(':hover'))).toBe(false);
        await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
        await expect(beside).toHaveText('Behind the dialog');
        await close.click();
        await expect(dialog).toBeHidden();
        await expect(beside).toHaveJSProperty('inert', false);
        await expect(beside).toHaveAttribute('aria-hidden', 'false');
        await expect(beside).toHaveCSS('pointer-events', 'auto');
        expect(await beside.evaluate((node) => (node as HTMLElement).style.getPropertyPriority('pointer-events'))).toBe('important');
        await beside.click();
        await expect(beside).toHaveText('Clicked');
        await unmountAdapterScenario(page);
      });
    }
  }

  for (const kind of ['input', 'select', 'trigger'] as const) {
    test(`${framework} iOS touch lock permits only the portaled ${kind} list`, async ({ page, browserName }) => {
      const dialog = await openDialog(page, framework, 'popup shadow', true, kind);
      const list = await openList(page, dialog, kind);
      await expect(page.locator('body')).toHaveCSS('position', 'fixed');
      expect(await list.evaluate((node) => {
        const allowed = (target: Element) => {
          const move = new Event('touchmove', { composed: true, bubbles: true, cancelable: true });
          Object.defineProperty(move, 'touches', { value: [{}] });
          return target.dispatchEvent(move);
        };
        return {
          scrollable: node.scrollHeight > node.clientHeight,
          option: allowed(node.querySelector('[role="option"]')!),
          background: allowed(document.getElementById('beside')!),
        };
      })).toEqual({ scrollable: true, option: true, background: false });
      // Chromium also accepts a browser-dispatched swipe. The other engines
      // exercise the cancelable event above with the same iOS lock enabled.
      if (browserName === 'chromium') {
        const session = await page.context().newCDPSession(page);
        try {
          const box = (await list.boundingBox())!;
          const x = box.x + box.width / 2;
          const y = box.y + box.height * 0.8;
          await session.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
          for (let step = 1; step <= 5; step++) {
            await session.send('Input.dispatchTouchEvent', {
              type: 'touchMove', touchPoints: [{ x, y: y - step * box.height / 8 }],
            });
          }
          await session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
          await expect.poll(() => list.evaluate((node) => node.scrollTop)).toBeGreaterThan(0);
          expect(await page.evaluate(() => window.scrollY)).toBe(0);
        } finally {
          await session.detach();
        }
      }
      await page.keyboard.press('Escape');
      await expect(list).toBeHidden();
      await dialog.getByRole('button', { name: /close dialog/i }).click();
      await expect(page.locator('body')).not.toHaveCSS('position', 'fixed');
      await unmountAdapterScenario(page);
    });
  }
}
