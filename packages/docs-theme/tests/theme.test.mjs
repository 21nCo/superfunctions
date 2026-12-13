import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import {
  DocsSidebarFooter,
  createBaseLayoutOptions,
  docsGenerateMetadata,
  docsOgImagePath,
  docsPageMetadata,
  docsPagePath,
  docsSearchApi,
  docsRobots,
  docsRootMetadata,
  isIndexableDocsBuild,
} from '@superfunctions/docs-theme';
import { diagramWidth, mermaidConfig } from '@superfunctions/docs-theme/mermaid';
import { OG_IMAGE_PATH } from '../../../scripts/fumadocs-next-config.mjs';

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

const gitConfig = { user: '21nCo', repo: 'superfunctions', branch: 'dev' };


test('custom navigation and reserved branch characters preserve the public URL contract', () => {
  const options = createBaseLayoutOptions('API & Guides', {
    ...gitConfig,
    branch: 'release/docs #1?preview=true',
  }, '/reference');
  assert.deepEqual(options.nav, { title: 'API & Guides', url: '/reference' });
  assert.equal(options.githubUrl, 'https://github.com/21nCo/superfunctions/tree/release%2Fdocs%20%231%3Fpreview%3Dtrue');
});

test('the header links back to the product landing and to Superfunctions with plain anchors', () => {
  const { links } = createBaseLayoutOptions('DataFn', gitConfig);
  assert.deepEqual(links.map((link) => [link.type, link.children.type, link.children.props.href, link.children.props.children]), [
    ['custom', 'a', '/', 'DataFn home'],
    ['custom', 'a', 'https://superfunctions.com', 'Superfunctions'],
  ]);
});

test('the sidebar footer links the landing, Superfunctions and 21n', () => {
  const footer = DocsSidebarFooter({ host: 'datafn.dev' });
  const hrefs = [];
  const walk = (node) => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (!node || typeof node !== 'object') return;
    if (node.type === 'a') hrefs.push([node.props.href, node.props.children]);
    walk(node.props?.children);
  };
  walk(footer);
  assert.deepEqual(hrefs, [['/', 'datafn.dev'], ['https://superfunctions.com', 'Superfunctions'], ['https://21n.co', '21n']]);
});

test('base layout results do not share mutable navigation objects', () => {
  const first = createBaseLayoutOptions('First', gitConfig);
  first.nav.title = 'Changed';
  first.nav.url = '/changed';
  assert.deepEqual(createBaseLayoutOptions('Second', gitConfig).nav, {
    title: 'Second', url: '/docs',
  });
});

const site = { name: 'DataFn Docs', description: 'Docs for DataFn.', siteUrl: 'https://datafn.dev' };

test('the Open Graph image sits under /docs on Cloudflare builds, where the deploy stages it', () => {
  assert.equal(docsOgImagePath({}), '/opengraph-image');
  assert.equal(docsOgImagePath({ CLOUDFLARE_DOCS_DEPLOY: '0' }), '/opengraph-image');
  assert.equal(docsOgImagePath({ CLOUDFLARE_DOCS_DEPLOY: '1' }), OG_IMAGE_PATH);
});

test('root metadata names the site, follows the indexing policy and uses the build image', () => {
  const metadata = docsRootMetadata(site, { CLOUDFLARE_DOCS_DEPLOY: '1', VITE_SITE_ENVIRONMENT: 'dev' });
  assert.equal(metadata.metadataBase.href, 'https://datafn.dev/');
  assert.deepEqual(metadata.robots, { index: false, follow: false });
  assert.deepEqual(metadata.title, { default: 'DataFn Docs', template: '%s | DataFn Docs' });
  assert.equal(metadata.openGraph.url, 'https://datafn.dev');
  assert.deepEqual(metadata.openGraph.images, [
    { url: '/docs/opengraph-image.png', width: 1200, height: 630, alt: 'DataFn Docs' },
  ]);
  assert.deepEqual(metadata.twitter.images, ['/docs/opengraph-image.png']);
  assert.deepEqual(docsRootMetadata(site, { VITE_SITE_ENVIRONMENT: 'live' }).robots, { index: true, follow: true });
});

test('page metadata is canonical to the page and carries the site name', () => {
  const metadata = docsPageMetadata({ title: 'Setup', description: 'Install it.', path: '/docs/setup' }, 'DataFn Docs', {});
  assert.deepEqual(metadata.alternates, { canonical: '/docs/setup' });
  assert.equal(metadata.openGraph.siteName, 'DataFn Docs');
  assert.equal(metadata.openGraph.url, '/docs/setup');
  assert.deepEqual(metadata.openGraph.images, [
    { url: '/opengraph-image', width: 1200, height: 630, alt: 'Setup | DataFn Docs' },
  ]);
  assert.equal(metadata.twitter.description, 'Install it.');
});

test('generated page metadata resolves the slug and rejects unknown pages', async () => {
  assert.equal(docsPagePath(undefined), '/docs');
  assert.equal(docsPagePath([]), '/docs');
  assert.equal(docsPagePath(['guides', 'setup']), '/docs/guides/setup');

  const pages = {
    'guides/setup': { title: 'Setup', description: 'Install it.', body: () => null },
    '': { title: 'Overview' },
  };
  const source = {
    getPage: (slug) => {
      const data = pages[(slug ?? []).join('/')];
      return data ? { data } : undefined;
    },
  };
  const notFound = () => {
    throw new Error('NEXT_NOT_FOUND');
  };
  const generateMetadata = docsGenerateMetadata(source, 'DataFn Docs', notFound, { CLOUDFLARE_DOCS_DEPLOY: '1' });
  const metadata = await generateMetadata({ params: Promise.resolve({ slug: ['guides', 'setup'] }) });
  assert.equal(metadata.title, 'Setup');
  assert.equal(metadata.description, 'Install it.');
  assert.deepEqual(metadata.alternates, { canonical: '/docs/guides/setup' });
  assert.equal(metadata.openGraph.images[0].url, '/docs/opengraph-image.png');
  const index = await generateMetadata({ params: Promise.resolve({}) });
  assert.equal(index.title, 'Overview');
  assert.equal(index.description, undefined);
  assert.deepEqual(index.alternates, { canonical: '/docs' });
  await assert.rejects(generateMetadata({ params: Promise.resolve({ slug: ['missing'] }) }), /NEXT_NOT_FOUND/);
});

test('diagrams use the theme palette in each scheme, never Mermaid\'s default colours', () => {
  const light = mermaidConfig('light');
  const dark = mermaidConfig('dark');
  assert.equal(light.theme, 'base');
  assert.equal(light.securityLevel, 'strict');
  assert.equal(light.suppressErrorRendering, true);
  assert.equal(light.themeVariables.background, '#ffffff');
  assert.equal(dark.themeVariables.background, '#0b0d0c');
  assert.equal(dark.themeVariables.primaryTextColor, '#e8e8e8');
  assert.notEqual(light.themeVariables.clusterBkg, '#ffffde');
  assert.notEqual(dark.themeVariables.clusterBkg, '#ffffde');
});

test('a diagram fits the column down to three quarters of its size, then scrolls', () => {
  assert.equal(diagramWidth(800), 'min(800px, max(100%, 600px))');
  assert.equal(diagramWidth(2904), 'min(2904px, max(100%, 2178px))');
});

test('the search index is read from /docs/api on Cloudflare builds', () => {
  assert.equal(docsSearchApi({}), '/api/search');
  assert.equal(docsSearchApi({ CLOUDFLARE_DOCS_DEPLOY: '1' }), '/docs/api/search');
});
