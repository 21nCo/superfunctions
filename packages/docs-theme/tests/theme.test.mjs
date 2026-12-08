import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { createBaseLayoutOptions, docsRobots, isIndexableDocsBuild } from '@superfunctions/docs-theme';

test('only live builds, or Vercel production without a site environment, are indexable', () => {
  assert.equal(isIndexableDocsBuild({ VITE_SITE_ENVIRONMENT: 'live' }), true);
  assert.equal(isIndexableDocsBuild({ VITE_SITE_ENVIRONMENT: 'dev', VERCEL_ENV: 'production' }), false);
  assert.equal(isIndexableDocsBuild({ VITE_SITE_ENVIRONMENT: '', VERCEL_ENV: 'production' }), false);
  assert.equal(isIndexableDocsBuild({ VERCEL_ENV: 'production' }), true);
  assert.equal(isIndexableDocsBuild({ VERCEL_ENV: 'preview' }), false);
  assert.equal(isIndexableDocsBuild({}), false);
  assert.deepEqual(docsRobots({}), { index: false, follow: false });
  assert.deepEqual(docsRobots({ VITE_SITE_ENVIRONMENT: 'live' }), { index: true, follow: true });
});

test('the published tokens carry the light and dark Superfunctions palette', () => {
  const css = readFileSync(new URL('../dist/tokens.css', import.meta.url), 'utf8');
  assert.match(css, /:root\s*{[^}]*--color-fd-ring:\s*#10b981;/);
  assert.match(css, /\.dark\s*{[^}]*--color-fd-ring:\s*#38f59b;/);
  assert.match(css, /--radius-lg:\s*0px;/);
});

const gitConfig = { user: '21nCo', repo: 'super-functions', branch: 'dev' };


test('custom navigation and reserved branch characters preserve the public URL contract', () => {
  const options = createBaseLayoutOptions('API & Guides', {
    ...gitConfig,
    branch: 'release/docs #1?preview=true',
  }, '/reference');
  assert.deepEqual(options, {
    nav: { title: 'API & Guides', url: '/reference' },
    githubUrl: 'https://github.com/21nCo/super-functions/tree/release%2Fdocs%20%231%3Fpreview%3Dtrue',
  });
});

test('base layout results do not share mutable navigation objects', () => {
  const first = createBaseLayoutOptions('First', gitConfig);
  first.nav.title = 'Changed';
  first.nav.url = '/changed';
  assert.deepEqual(createBaseLayoutOptions('Second', gitConfig).nav, {
    title: 'Second', url: '/docs',
  });
});
