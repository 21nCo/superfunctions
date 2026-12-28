import { describe, expect, it } from 'vitest';
import { catalogTopbarHtml, type CatalogFramework } from '../catalog-presentation.js';
import { stripCatalogBasePath } from '../catalog-routing.js';

const origin = 'https://catalog.example.test';
const frameworks: CatalogFramework[] = ['react', 'svelte', 'solid'];

type ParsedElement = { name: string; attributes: Array<[string, string]> };

const entities: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', '#039': "'", '#39': "'" };

function decodeAttribute(value: string): string {
  return value.replace(/&(amp|lt|gt|quot|#0?39);/g, (_, entity: string) => entities[entity]);
}

// Scans start tags the way an HTML tokenizer reads attributes, so an unescaped
// quote in a value ends the value early and shows up as an extra attribute.
function parseStartTags(html: string): ParsedElement[] {
  const elements: ParsedElement[] = [];
  let index = 0;
  while ((index = html.indexOf('<', index)) !== -1) {
    index += 1;
    if (!/[a-z]/i.test(html[index] ?? '')) continue;
    const name = /^[a-z0-9-]+/i.exec(html.slice(index))![0].toLowerCase();
    index += name.length;
    const attributes: Array<[string, string]> = [];
    for (;;) {
      while (/\s|\//.test(html[index] ?? '')) index += 1;
      if (index >= html.length || html[index] === '>') break;
      let attributeName = '';
      do {
        attributeName += html[index];
        index += 1;
      } while (index < html.length && !/[\s/>=]/.test(html[index]));
      while (/\s/.test(html[index] ?? '')) index += 1;
      let value = '';
      if (html[index] === '=') {
        index += 1;
        while (/\s/.test(html[index] ?? '')) index += 1;
        const quote = html[index];
        if (quote === '"' || quote === "'") {
          const end = html.indexOf(quote, index + 1);
          value = html.slice(index + 1, end === -1 ? html.length : end);
          index = end === -1 ? html.length : end + 1;
        } else {
          const start = index;
          while (index < html.length && !/[\s>]/.test(html[index])) index += 1;
          value = html.slice(start, index);
        }
      }
      attributes.push([attributeName.toLowerCase(), decodeAttribute(value)]);
    }
    elements.push({ name, attributes });
  }
  return elements;
}

function frameworkSwitcherFragment(html: string): string {
  const start = html.indexOf('<details class="catalog-framework-switcher">');
  const end = html.indexOf('</details>', start);
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
  return html.slice(start, end);
}

function switcherLinks(currentPath: string, framework: CatalogFramework = 'react') {
  const elements = parseStartTags(frameworkSwitcherFragment(catalogTopbarHtml('/components/react', framework, currentPath)));
  return { elements, links: elements.filter((element) => element.name === 'a') };
}

function expectSingleSameOriginLinks(currentPath: string, expectedPath: string) {
  const { elements, links } = switcherLinks(currentPath);
  expect(elements.map((element) => element.name)).toEqual([
    'details', 'summary', 'span', 'div',
    ...frameworks.flatMap(() => ['a', 'span', 'small']),
  ]);
  expect(links).toHaveLength(frameworks.length);
  links.forEach((link, position) => {
    const expectedHref = `/components/${frameworks[position]}${expectedPath}`;
    const attributeNames = link.attributes.map(([name]) => name);
    expect(attributeNames).toEqual(position === 0 ? ['href', 'aria-current'] : ['href']);
    const href = link.attributes[0][1];
    expect(href).toBe(expectedHref);
    expect(new URL(href, origin).origin).toBe(origin);
  });
}

describe('catalog topbar framework switcher', () => {
  it('keeps raw quotes, apostrophes, ampersands and angle brackets inside one href', () => {
    const hostilePath = `/patterns/x" data-injected="1' onclick='y&z=<b>`;
    expectSingleSameOriginLinks(hostilePath, hostilePath);

    const html = catalogTopbarHtml('/components/react', 'react', hostilePath);
    expect(html).not.toContain('data-injected="1"');
    expect(html).not.toContain('<b>');
    expect(frameworkSwitcherFragment(html)).toContain(
      'href="/components/svelte/patterns/x&quot; data-injected=&quot;1&#039; onclick=&#039;y&amp;z=&lt;b&gt;"',
    );
  });

  it('round-trips an encoded pathname through catalog routing to one same-origin href', () => {
    const internalPath = stripCatalogBasePath('/components/react/patterns/%22quoted%22%3Cb%3E/', '/components/react');
    expect(internalPath).toBe('/patterns/%22quoted%22%3Cb%3E');
    expectSingleSameOriginLinks(internalPath, internalPath);
  });

  it('keeps the components root link unchanged', () => {
    expectSingleSameOriginLinks('/', '/');
  });
});

describe('catalog topbar GitHub link', () => {
  it('opens the public dev source', () => {
    const githubLinks = parseStartTags(catalogTopbarHtml('/components/react', 'react', '/'))
      .filter((element) => element.attributes.some(([name, value]) => name === 'class' && value.includes('catalog-github-link')));
    expect(githubLinks).toHaveLength(1);
    expect(githubLinks[0].attributes).toContainEqual(['href', 'https://github.com/21nCo/superfunctions/tree/dev/uifn']);
  });
});
