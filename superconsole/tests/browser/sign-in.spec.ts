import { expect, test, type Locator, type Page, type Request } from 'playwright/test';

const modules = ['AccountsFn', 'RecordsFn', 'MessagesFn'];

for (const { module, parent, parentId, lists } of [
  { module: 'AuthFn', parent: 'Users', parentId: 'test/user %', lists: { Sessions: 'test-session' } },
  { module: 'DataFn', parent: 'Resources', parentId: 'tasks', lists: { Records: 'tasks:test-record' } },
  { module: 'FileFn', parent: 'Files', parentId: 'test-file', lists: {
    Versions: 'test-version-1', Grants: 'test-grant', 'Share Links': 'test-file', Artifacts: 'test-artifact',
  } },
]) {
  test(`opens the real ${module} related lists from a record`, async ({ page }) => {
    await submitPassword(page, 'operator@example.test');
    await page.getByRole('button', { name: `Open ${module}`, exact: true }).click();
    await page.getByRole('button', { name: `Open ${parent}`, exact: true }).click();
    await page.getByRole('button', { name: `Open ${parentId}`, exact: true }).click();
    await expect(page.getByText('Properties', { exact: true })).toBeVisible();
    const parentUrl = page.url();
    for (const [name, row] of Object.entries(lists)) {
      await page.locator('.related-resource-list > div').filter({ hasText: name }).getByRole('button', { name: 'Open', exact: true }).click();
      await expect(page.getByRole('heading', { level: 1, name, exact: true })).toBeVisible();
      await expect(page.getByRole('row').filter({ hasText: row })).toBeVisible();
      if (name === 'Versions') {
        await page.getByRole('button', { name: 'Load next page' }).click();
        await expect(page.getByRole('row').filter({ hasText: 'test-version-2' })).toBeVisible();
      }
      if (name === 'Records') {
        await page.getByRole('button', { name: `Open ${row}`, exact: true }).click();
        await expect(page.getByText('Properties', { exact: true })).toBeVisible();
        await page.locator('.page-header__back').click();
        await expect(page.getByRole('row').filter({ hasText: row })).toBeVisible();
      }
      await page.goto(parentUrl);
    }
  });
}

test('names the required context when a related list is opened without its parent', async ({ page }) => {
  await submitPassword(page, 'operator@example.test');
  await expect(page).toHaveURL('/');
  await page.goto('/modules/authfn/sessions');
  await expect(page.getByText('userId is required to browse Sessions.')).toBeVisible();
});

async function submitPassword(page: Page, email: string, scope = '', beforeSubmit?: () => Promise<unknown>) {
  await page.goto(`/sign-in${scope}`, { waitUntil: 'networkidle' });
  // A full page load clears this marker, so the overview must appear without one.
  await page.evaluate(() => { document.documentElement.dataset.sameDocument = 'true'; });
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill('test-password');
  await beforeSubmit?.();
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
}

async function expectSignedInOverview(page: Page, scope = '') {
  await expect(page).toHaveURL(`/${scope}`);
  await expect(page.locator('.operator-sidebar--desktop').getByText('Test Operator')).toBeVisible();
  for (const name of modules) await expect(page.getByRole('heading', { name, exact: true })).toBeVisible();
  await expect(page.getByText('Authentication required')).toHaveCount(0);
  await expect(page.locator('html')).toHaveAttribute('data-same-document', 'true');
}

/** The painted frame of a control. Colours are read as RGBA pixels, so any colour space compares. */
function frameOf(locator: Locator) {
  return locator.evaluate((element) => {
    const context = document.createElement('canvas').getContext('2d')!;
    const paint = (color: string) => {
      context.clearRect(0, 0, 1, 1);
      context.fillStyle = color;
      context.fillRect(0, 0, 1, 1);
      return [...context.getImageData(0, 0, 1, 1).data];
    };
    const style = getComputedStyle(element);
    return {
      widths: [style.borderTopWidth, style.borderRightWidth, style.borderBottomWidth, style.borderLeftWidth].map(parseFloat),
      style: style.borderTopStyle,
      border: paint(style.borderTopColor),
      background: paint(style.backgroundColor),
      padding: parseFloat(style.paddingLeft),
    };
  });
}

test('signs in with a password and shows the overview without a reload', async ({ page }) => {
  await submitPassword(page, 'operator@example.test');
  await expectSignedInOverview(page);
});

test('signs in with a scope in the address and keeps it without a reload', async ({ page }) => {
  await submitPassword(page, 'operator@example.test', '?workspaceId=test-workspace');
  await expectSignedInOverview(page, '?workspaceId=test-workspace');
});

test('signs in with a second factor and shows the overview without a reload', async ({ page }) => {
  await submitPassword(page, 'second-factor@example.test');
  await page.getByLabel('Verification or recovery code').fill('000000');
  await page.getByRole('button', { name: 'Verify and continue' }).click();
  await expectSignedInOverview(page);
});

for (const colorScheme of ['light', 'dark'] as const) {
  test(`frames the sign-in fields and fills the button in ${colorScheme}`, async ({ page }) => {
    await page.emulateMedia({ colorScheme });
    await page.goto('/sign-in', { waitUntil: 'networkidle' });
    for (const label of ['Email', 'Password']) {
      const frame = await frameOf(page.getByLabel(label));
      expect(Math.min(...frame.widths), `${label} border width`).toBeGreaterThanOrEqual(1);
      expect(frame.style, `${label} border style`).toBe('solid');
      expect(frame.border[3], `${label} border opacity`).toBeGreaterThan(0);
      expect(frame.border, `${label} border colour`).not.toEqual(frame.background);
      expect(frame.padding, `${label} padding`).toBeGreaterThan(0);
    }
    const button = await frameOf(page.getByRole('button', { name: 'Sign in', exact: true }));
    expect(button.background[3], 'button fill opacity').toBe(255);
    expect(button.padding, 'button padding').toBeGreaterThan(0);
  });
}

for (const width of [1280, 390]) {
  test(`keeps module names, descriptions and badges apart at ${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await submitPassword(page, 'operator@example.test');
    await expect(page).toHaveURL('/');
    await page.goto('/', { waitUntil: 'networkidle' });
    for (const name of modules) {
      const card = page.locator('.module-card').filter({ has: page.getByRole('heading', { name, exact: true }) });
      const box = async (part: string) => (await card.locator(`[data-uifn-part='${part}']`).boundingBox())!;
      const [header, title, description, action] = [await box('header'), await box('title'), await box('description'), await box('action')];
      const badge = (await card.locator('.status-badge').boundingBox())!;
      const apart = (a: typeof title, b: typeof title) =>
        a.x + a.width <= b.x || b.x + b.width <= a.x || a.y + a.height <= b.y || b.y + b.height <= a.y;
      expect(apart(title, badge), `${name}: badge beside the name`).toBe(true);
      expect(apart(description, badge), `${name}: badge beside the description`).toBe(true);
      expect(description.width, `${name}: description width`).toBeGreaterThan(header.width / 2);
      expect(badge.x + badge.width, `${name}: badge inside the card`).toBeLessThanOrEqual(header.x + header.width);
      expect(action.width, `${name}: badge inside its cell`).toBeGreaterThanOrEqual(badge.width);
    }
  });
}

test('keeps long card names and the search button whole on a narrow screen', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 900 });
  await submitPassword(page, 'operator@example.test');
  await expect(page).toHaveURL('/');
  const overflow = (locator: Locator) =>
    locator.evaluateAll((elements) => elements.map((element) => element.scrollWidth - element.clientWidth));
  for (const [path, card] of [['/mcp', '.tool-card'], ['/search?q=record', '.search-result']]) {
    await page.goto(path, { waitUntil: 'networkidle' });
    const titles = page.locator(`${card} [data-uifn-part='title']`);
    await expect(titles.first()).toBeVisible();
    expect.soft(Math.max(...await overflow(titles)), `${path}: name inside its column`).toBeLessThanOrEqual(0);
  }
  const button = page.locator('.global-search').getByRole('button', { name: 'Search', exact: true });
  expect.soft(await overflow(button), 'label inside the search button').toEqual([0]);
});

test('loads the overview again when Retry follows a failed answer', async ({ page }) => {
  await submitPassword(page, 'operator@example.test', '', () => page.route('**/api/admin/v1/overview*', (route) => route.fulfill({
    status: 503,
    json: { ok: false, error: { code: 'UNAVAILABLE', message: 'The overview is unavailable.' } },
  }), { times: 1 }));
  await expect(page.getByText('The overview is unavailable.')).toBeVisible();
  await page.getByRole('button', { name: 'Retry', exact: true }).click();
  await expectSignedInOverview(page);
  await expect(page.getByText('The overview is unavailable.')).toHaveCount(0);
});

test('keeps the page Back opens while the refresh after sign-in is pending', async ({ page }) => {
  await page.goto('/?focus=alerts', { waitUntil: 'networkidle' });
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page).toHaveURL('/sign-in');
  await page.getByLabel('Email').fill('operator@example.test');
  await page.getByLabel('Password').fill('test-password');

  let release = () => {};
  const released = new Promise<void>((resolve) => { release = resolve; });
  const refresh: Request[] = [];
  for (const path of ['registry', 'overview']) {
    await page.route(`**/api/admin/v1/${path}*`, async (route) => {
      refresh.push(route.request());
      await released;
      await route.continue();
    }, { times: 1 });
  }
  await page.locator('.sign-in-form').getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect.poll(() => refresh.length).toBe(2);
  await page.goBack();
  await expect(page.locator('.operator-sidebar--desktop').getByText('Test Operator')).toBeVisible();

  release();
  // Nothing the sign-in page waits for is pending after both answers and a further round trip.
  for (const request of refresh) await (await request.response())!.finished();
  await page.evaluate(async () => { await (await fetch('/sign-in')).text(); });
  await expect(page).toHaveURL('/?focus=alerts');
});

for (const colorScheme of ['light', 'dark'] as const) {
  test(`fills the confirm button of a destructive action with the danger colour in ${colorScheme}`, async ({ page }) => {
    await page.emulateMedia({ colorScheme });
    await submitPassword(page, 'operator@example.test');
    await expect(page).toHaveURL('/');
    await page.goto('/modules/accountsfn/records', { waitUntil: 'networkidle' });
    await page.getByRole('button', { name: 'Delete user', exact: true }).click();
    const confirm = page.getByRole('button', { name: 'Confirm Delete user', exact: true });
    await expect(confirm).toBeVisible();
    const danger = await confirm.evaluate((button) => {
      const swatch = document.createElement('i');
      swatch.style.backgroundColor = 'var(--uifn-color-danger-solid)';
      button.append(swatch);
      const color = getComputedStyle(swatch).backgroundColor;
      swatch.remove();
      return color;
    });
    expect(danger).not.toBe('rgba(0, 0, 0, 0)');
    await expect(confirm).toHaveCSS('background-color', danger);
  });
}
