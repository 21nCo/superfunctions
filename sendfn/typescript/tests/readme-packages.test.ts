import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');

const releases: { name: string }[] = JSON.parse(read('../../../release-packages.json'));
const scopedPackages = releases.map(({ name }) => name).filter((name) => name.startsWith('@sendfn/'));

describe('README "Packages" section', () => {
  it.each(['front-door.template.md', 'README.md'])('%s lists every @sendfn package registered for release', (file) => {
    const markdown = read(`../${file}`).replace(/\r\n/g, '\n');
    const section = markdown.split(/^## /m).find((part) => part.startsWith('Packages\n')) ?? '';
    const listed = [...section.matchAll(/^\| `(@sendfn\/[^`]+)` \|/gm)].map(([, name]) => name);
    expect(scopedPackages).toContain('@sendfn/node');
    expect(listed.sort()).toEqual([...scopedPackages].sort());
  });
});
