import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import {
  BareReadmeError,
  GENERATED_NOTE,
  absolutizeLinks,
  IMPORT_CONDITIONS,
  exportsSubpath,
  targetResolves,
  extractRegion,
  frontDoorSpecifiers,
  githubBase,
  linkProblems,
  readmeProblems,
  run,
  shiftHeadings,
} from './bare-readme.mjs';

const BASE = 'https://github.com/example/repo';
const blob = file => `${BASE}/blob/dev/${file}`;

function write(file, text) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
}

/** A checkout with @fixture/core, @fixture/cli and the bare package `fixture` fronting both. */
function checkout(t, { template } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'bare-readme-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repository = { type: 'git', url: 'git+https://github.com/example/repo.git', directory: 'fixture/bare' };
  write(path.join(root, 'fixture/core/package.json'), JSON.stringify({ name: '@fixture/core', version: '1.0.0' }));
  write(path.join(root, 'fixture/cli/package.json'), JSON.stringify({ name: '@fixture/cli', version: '1.0.0' }));
  write(path.join(root, 'fixture/bare/package.json'), JSON.stringify({ name: 'fixture', version: '1.0.0', exports: { '.': './index.js' }, bin: { fixture: './bin/cli.mjs' }, repository }));
  write(path.join(root, 'release-packages.json'), JSON.stringify([
    { slug: 'fixture-core', path: 'fixture/core', name: '@fixture/core' },
    { slug: 'fixture-cli', path: 'fixture/cli', name: '@fixture/cli' },
    { slug: 'fixture', path: 'fixture/bare', name: 'fixture', kind: 'bare', core: 'fixture-core', cli: 'fixture-cli' },
  ]));
  write(path.join(root, 'fixture/core/README.md'), [
    '# @fixture/core',
    '<!-- region:usage -->',
    '```ts',
    "import { thing } from '@fixture/core';",
    "import { extra } from '@fixture/core/extra';",
    '```',
    'See [the guide](../docs/guide.md#setup).',
    '<!-- endregion:usage -->',
    '',
  ].join('\n'));
  write(path.join(root, 'fixture/cli/README.md'), [
    '# @fixture/cli',
    '<!-- region:intro -->',
    'The fixture CLI.',
    '<!-- endregion:intro -->',
    '<!-- region:commands -->',
    '#### Commands',
    '```bash',
    'npm install --save-dev @fixture/cli',
    'npx @fixture/cli init',
    '```',
    '<!-- endregion:commands -->',
    '',
  ].join('\n'));
  write(path.join(root, 'fixture/bare/front-door.template.md'), template ?? [
    '# fixture',
    '',
    'Fixture does things. Its CLI is `@fixture/cli`: `npm install @fixture/cli` installs only that.',
    '',
    '## Install',
    '',
    '```bash',
    'npm install fixture',
    '```',
    '',
    '## Usage',
    '',
    '<!-- include ../core/README.md#usage -->',
    '',
    '<!-- include ../cli/README.md#commands shift=-1 -->',
    '',
    '## Packages',
    '',
    '- `@fixture/core`, `@fixture/cli` ([source](../core))',
    '',
  ].join('\n'));
  return root;
}

test('githubBase reads the repository URL', () => {
  assert.equal(githubBase({ url: 'git+https://github.com/21nCo/superfunctions.git' }), 'https://github.com/21nCo/superfunctions');
  assert.equal(githubBase('github:owner/name'.replace('github:', 'https://github.com/')), 'https://github.com/owner/name');
  assert.throws(() => githubBase({ url: 'https://gitlab.com/a/b.git' }), BareReadmeError);
});

test('extractRegion returns the lines between the markers, and refuses a missing region', () => {
  assert.deepEqual(extractRegion('a\n<!-- region:x -->\nb\nc\n<!-- endregion:x -->\nd', 'x', 'f.md'), ['b', 'c']);
  assert.throws(() => extractRegion('<!-- region:x -->\nb', 'x', 'f.md'), /f\.md has no region "x"/);
  assert.throws(() => extractRegion('nothing', 'y', 'f.md'), BareReadmeError);
  // Markers start at column 0 (an indented pair is literal code in the source README).
  assert.throws(() => extractRegion('    <!-- region:x -->\n    example\n    <!-- endregion:x -->', 'x', 'f.md'), /indented region "x" marker/);
  // A marker in a code block is an example, even when it is the only one.
  assert.throws(() => extractRegion('```md\n<!-- region:x -->\nexample\n<!-- endregion:x -->\n```', 'x', 'f.md'), /marker inside a code block/);
  // A marker shown in an example makes the region ambiguous.
  assert.throws(() => extractRegion('```md\n<!-- region:x -->\nexample\n<!-- endregion:x -->\n```\n<!-- region:x -->\nreal\n<!-- endregion:x -->', 'x', 'f.md'), /more than once/);
});

test('shiftHeadings moves headings outside code fences only', () => {
  assert.deepEqual(shiftHeadings(['#### A', '```sh', '# comment', '```', '## B'], -1), ['### A', '```sh', '# comment', '```', '# B']);
  assert.throws(() => shiftHeadings(['# A'], -1), BareReadmeError);
});

test('absolutizeLinks points relative links at GitHub and leaves the rest alone', () => {
  const out = absolutizeLinks([
    'See [guide](../docs/guide.md#setup), [site](https://example.com), [here](#local) and ![logo](./logo.png "Logo").',
    '[ref]: ./ref.md',
    'Code `[x](./not-a-link.md)` stays.',
    '<img src="img/a.png"> <a href="../docs/">docs</a>',
    '```md',
    '[inside](./fence.md)',
    '```',
  ], 'pkg/core/README.md', BASE);
  assert.deepEqual(out, [
    `See [guide](${blob('pkg/docs/guide.md')}#setup), [site](https://example.com), [here](#local) and ![logo](${BASE}/raw/dev/pkg/core/logo.png "Logo").`,
    '[ref]: ./ref.md',
    'Code `[x](./not-a-link.md)` stays.',
    '<img src="img/a.png"> <a href="../docs/">docs</a>',
    '```md',
    '[inside](./fence.md)',
    '```',
  ]);
  assert.throws(() => absolutizeLinks(['[up](../../../outside.md)'], 'pkg/core/README.md', BASE), /links outside the repository/);
  // A leading slash is the repository root; a code-span label is still a link; a link inside a code span is not.
  assert.deepEqual(absolutizeLinks(['[guide](/docs/guide.md#a) [repo](/)', 'Run [`init`](./init.md), not `[x](./x.md)`.'], 'pkg/core/README.md', BASE), [
    `[guide](${blob('docs/guide.md')}#a) [repo](${BASE})`,
    `Run [\`init\`](${blob('pkg/core/init.md')}), not \`[x](./x.md)\`.`,
  ]);
  // Reference definitions and raw HTML are not rewritten (linkProblems rejects them).
  assert.deepEqual(absolutizeLinks(['[guide]: <./guide.md>'], 'pkg/core/README.md', BASE), ['[guide]: <./guide.md>']);
  // With the checkout at hand, a link to a folder points at its tree page.
  const root = mkdtempSync(path.join(tmpdir(), 'bare-readme-links-'));
  mkdirSync(path.join(root, 'pkg/python'), { recursive: true });
  try {
    assert.deepEqual(absolutizeLinks(['[python](../python) and [missing](../nope.md)'], 'pkg/core/README.md', BASE, root), [
      `[python](${BASE}/tree/dev/pkg/python) and [missing](${blob('pkg/nope.md')})`,
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  // Only plain relative paths are rewritten: angle brackets, spaces, queries, percent-encoding and entities are left
  // as written, for linkProblems to reject.
  for (const line of ['[Guide](<./Setup Guide.md>)', '[Swift](../swift?plain=1)', '[Docs](&#47;README.md)', '[Docs](./a%2Fb.md)']) {
    assert.deepEqual(absolutizeLinks([line], 'pkg/core/README.md', BASE), [line], line);
    assert.notDeepEqual(linkProblems(line), [], line);
  }
  // A reference definition keeps its title; inline code and fences may show any form.
  assert.deepEqual(absolutizeLinks(['[logo]: ./logo.png "Architecture"', 'Write `![Logo][logo]` or `[x](./x.md \'t\')`.'], 'pkg/core/README.md', BASE), [
    '[logo]: ./logo.png "Architecture"',
    'Write `![Logo][logo]` or `[x](./x.md \'t\')`.',
  ]);
  // A fragment is kept but not used for the folder check.
  const queryRoot = mkdtempSync(path.join(tmpdir(), 'bare-readme-query-'));
  mkdirSync(path.join(queryRoot, 'pkg/swift'), { recursive: true });
  try {
    assert.deepEqual(absolutizeLinks(['[Swift](../swift#readme)'], 'pkg/core/README.md', BASE, queryRoot), [`[Swift](${BASE}/tree/dev/pkg/swift#readme)`]);
  } finally {
    rmSync(queryRoot, { recursive: true, force: true });
  }
  // Rewriting an earlier link never shifts a later code span out from under its literal HTML.
  assert.deepEqual(absolutizeLinks(['[a](./a.md) then `<a href="./literal.md">`'], 'pkg/core/README.md', BASE), [
    `[a](${blob('pkg/core/a.md')}) then \`<a href="./literal.md">\``,
  ]);
});

test('frontDoorSpecifiers renames imports, installs and npx runs of the core and CLI', () => {
  const out = frontDoorSpecifiers([
    "import { a } from '@fixture/core';",
    'import { b } from "@fixture/core";',
    "import '@fixture/core';",
    "const c = await import('@fixture/core');",
    "const d = require('@fixture/core');",
    "import { e } from '@fixture/core/sub';",
    "import { f } from '@fixture/core-extra';",
    'npm install @fixture/core @fixture/cli other',
    'npm i -D @fixture/cli',
    '$ pnpm add @fixture/core',
    'npx @fixture/cli init',
    'npx @fixture/cli@latest init',
    'npm install -D @fixture/cli@1.2.3',
    'npx -y @fixture/cli init',
    'npm exec --package=@fixture/cli -- fixture init',
    'The package "@fixture/core" is described in prose.',
  ], { name: 'fixture', core: '@fixture/core', cli: '@fixture/cli' });
  assert.deepEqual(out, [
    "import { a } from 'fixture';",
    'import { b } from "fixture";',
    "import 'fixture';",
    "const c = await import('fixture');",
    "const d = require('fixture');",
    "import { e } from '@fixture/core/sub';",
    "import { f } from '@fixture/core-extra';",
    'npm install fixture other',
    'npm i -D fixture',
    '$ pnpm add fixture',
    'npx fixture init',
    'npx fixture@latest init',
    'npm install -D fixture@1.2.3',
    'npx -y fixture init',
    'npm exec --package=fixture -- fixture init',
    'The package "@fixture/core" is described in prose.',
  ]);
  assert.deepEqual(frontDoorSpecifiers(["import x from '@fixture/core';"], { name: 'fixture', core: null, cli: null }), ["import x from '@fixture/core';"]);
  // One explicit version survives deduplication; two different ones are refused.
  const names = { name: 'fixture', core: '@fixture/core', cli: '@fixture/cli' };
  assert.deepEqual(frontDoorSpecifiers(['npm install @fixture/core @fixture/cli@1.2.3'], names), ['npm install fixture@1.2.3']);
  assert.throws(() => frontDoorSpecifiers(['npm install @fixture/core@1 @fixture/cli@2'], names), BareReadmeError);
  // A shell comment is kept as written and never sets the version; one naming the core or CLI is refused.
  assert.deepEqual(frontDoorSpecifiers(['npm install @fixture/core # the library'], names), ['npm install fixture # the library']);
  assert.throws(() => frontDoorSpecifiers(['npm install @fixture/core # For CLI-only users: @fixture/cli@1.2.3'], names), /comment names/);
  // The comment is checked as written, before any import in it could be renamed.
  assert.throws(() => frontDoorSpecifiers(['npm install @fixture/core # example: import { thing } from "@fixture/core"'], names), /comment names/);
  // A quoted or otherwise unrewritten run or install of the core or CLI is refused; prose about them is not.
  assert.throws(() => frontDoorSpecifiers(["npx '@fixture/cli' init"], names), /does not rewrite/);
  assert.throws(() => frontDoorSpecifiers(['npx \\', "  '@fixture/cli' init"], names), /does not rewrite/);
  assert.throws(() => frontDoorSpecifiers(['npx @fixture/\\', 'cli init'], names), /does not rewrite/);
  // A longer package name that starts with the core's is a different package.
  assert.deepEqual(frontDoorSpecifiers(['npm install @fixture/core.extra'], names), ['npm install @fixture/core.extra']);
  assert.throws(() => frontDoorSpecifiers(['npm install "@fixture/core"'], names), /does not rewrite/);
  assert.deepEqual(frontDoorSpecifiers(['`npx fixture` runs `@fixture/cli`.'], names), ['`npx fixture` runs `@fixture/cli`.']);
});

test('linkProblems rejects every relative target, reference definition and HTML tag with attributes', () => {
  const rewrite = line => absolutizeLinks([line], 'pkg/core/README.md', BASE).join('\n');
  for (const line of [
    '[![Logo](./logo.png)](./guide.md)', '[![Logo](./logo.png)](https://example.com/guide)',
    '[Docs ![badge](./badge svg)](https://example.com)',
    "[guide](./guide.md 'Guide')", '[guide](./guide.md (Guide))',
    "<img src='./logo.png'>", '<a href=./guide.md>guide</a>', '<img src="https://example.com/a.png">', '[x]: https://example.com', '[setup]: <./Setup Guide.md>', '<a href="./x.md">x</a>', '<img alt=\'x\'src="./a.png">', '<img/src="./a.png">', '<IMG SRC = "./logo.png">', "<a href = './guide.md'>Guide</a>", '<img srcset="./a.png 1x, ./b.png 2x">', '<video poster="./p.png">',
    '> [guide]: ./guide.md', '- [guide]: ./guide.md', '- > [guide]: ./guide.md', '1. > - [guide]: ./guide.md', '[guide]:', '[a\\]b]: ./guide.md', '[multi\nline]: ./guide.md',
    '<blockquote cite="./source.md">x</blockquote>', '<object data="./manual.pdf"></object>', '<form action="./submit">', '<a\nhref="./x.md">x</a>', '<div data-action="expand">x</div>', '<br/>', '<pre>\nraw\n</pre>', '<TEXTAREA>x</TEXTAREA>', '[gone](#not-a-heading)', '[gone](#missing "Tip")', '[gone](<#missing>)',
    // Every in-page link is refused, even one to a heading this README has.
    '## Y\n\n[y](#y)', '## Setup>\n\n## Setup\n\n[s](#setup-1)', '## Setup>\n\n## Setup\n\n[s](#setup)', '[See `[x]` ![Logo](https://example.com/l.png)](https://example.com)', '[See\n![Logo](https://example.com/l.png)](https://example.com)',
    '<img alt="a > b" src="./logo.png">', '<a title="Open > Settings" href="./guide.md">Guide</a>',
    '> ```md\n> [x](./x.md)\n> ```',
  ]) {
    assert.notDeepEqual(linkProblems(rewrite(line)), [], line);
  }
  // The supported forms come out clean once rewritten.
  // (A code span closes only on a backtick run of the same length, so the link after ``a`b`` is a real link.)
  for (const line of ['[Preview](https://example.com/view?src=logo.png)', '[Setup (CLI)](./guide.md)', '<https://example.com>', 'Line<br>break', '[x](./x.md)', '![x](./x.png "t")', '[x](https://example.com) [z](mailto:a@b.c) [h](https://example.com/page#heading)', '``a`b`` [x](./x.md) `c`', 'Use `[` in a sentence.\n\n![x](./x.png)']) {
    assert.deepEqual(linkProblems(rewrite(line)), [], line);
  }
  // With no reference definitions allowed, a reference-style image resolves to nothing and renders as plain text.
  for (const line of ['![Logo][logo]', '![logo][]', '![Build\nstatus][badge]']) assert.deepEqual(linkProblems(rewrite(line)), [], line);
  // Code shows link syntax only with absolute URLs.
  assert.notDeepEqual(linkProblems('```md\n[x](./x.md)\n```'), []);
  assert.deepEqual(linkProblems('```md\n[x](https://example.com/x.md)\n```'), []);
});

test('readmeProblems enforces the front-door README rules', () => {
  const manifest = { name: 'fixture', exports: {}, bin: { fixture: './bin/cli.mjs' } };
  const good = ['# fixture', '```bash', 'npm install fixture', 'npx fixture init', '```', '```ts', "import { a } from 'fixture';", '```', '## Usage', '## Packages', '## License'].join('\n');
  assert.deepEqual(readmeProblems(good, manifest), []);
  assert.deepEqual(readmeProblems(good.replace('npm install fixture', 'npm install @fixture/core'), manifest), ['shows no `npm install fixture` in a code block, though the package exports modules']);
  // A command-only front door needs npx, not an install line; dynamic imports count as imports.
  assert.deepEqual(readmeProblems(good.replace('npm install fixture\n', ''), { name: 'fixture', bin: {} }), []);
  assert.deepEqual(readmeProblems(good.replace("import { a } from 'fixture';", "const a = await import('fixture');"), manifest), []);
  // The Packages section names the scoped core and CLI.
  assert.deepEqual(readmeProblems(good, manifest, { core: '@fixture/core', cli: '@fixture/cli' }), ['its "## Packages" section does not name @fixture/core', 'its "## Packages" section does not name @fixture/cli']);
  assert.deepEqual(readmeProblems(good.replace('## Packages', '## Packages\n\n`@fixture/core` and `@fixture/cli`'), manifest, { core: '@fixture/core', cli: '@fixture/cli' }), []);
  assert.deepEqual(readmeProblems(good.replace('npx fixture init', 'npx fixture@latest init'), manifest), []);
  assert.deepEqual(readmeProblems(good.replace('## Packages', '## Packages\n\nUse @fixture/core. Run @fixture/cli.'), manifest, { core: '@fixture/core', cli: '@fixture/cli' }), []);
  // Exact names, in visible text.
  assert.equal(readmeProblems(good.replace('## Packages', '## Packages\n\n`@fixture/core-old` and `@fixture/cli-old`'), manifest, { core: '@fixture/core', cli: '@fixture/cli' }).length, 2);
  assert.equal(readmeProblems(good.replace('## Packages', '## Packages\n\n<!-- @fixture/core @fixture/cli -->'), manifest, { core: '@fixture/core', cli: '@fixture/cli' }).length, 2);
  // A stray comment delimiter in the section is refused, never rewritten into (or out of) a name.
  for (const names of ['`@fixture/co-->re` and `@fixture/c-->li`', '`@fixture/core-->old` and `@fixture/cli-->old`', '@fixture/core @fixture/cli <!-- unclosed']) {
    assert.match(readmeProblems(good.replace('## Packages', `## Packages\n\n${names}`), manifest, { core: '@fixture/core', cli: '@fixture/cli' }).join(), /stray HTML comment delimiter/, names);
  }
  assert.match(readmeProblems(good.replace('npx fixture init', ''), manifest).join(), /no `npx fixture`/);
  assert.deepEqual(readmeProblems(good.replace('npx fixture init', ''), { name: 'fixture', exports: {} }), []);
  assert.match(readmeProblems(good.replace("from 'fixture'", "from '@fixture/core'"), manifest).join(), /no import from "fixture"/);
  assert.match(readmeProblems(good.replace('## Packages', '## Other'), manifest).join(), /no "## Packages" section/);
  assert.match(readmeProblems(good.replace('## Usage\n## Packages', '## Packages\n## Usage\n## More'), manifest).join(), /one of the last two/);
  // An import counts only in a JavaScript or TypeScript code block, not in a shell comment.
  const shellOnly = ['# fixture', '```bash', 'npm install fixture # the library: import { a } from "fixture"', 'npx fixture init', '```', '## Packages'].join('\n');
  assert.match(readmeProblems(shellOnly, manifest).join(), /no import from "fixture" in a JavaScript or TypeScript code block/);
  // Commented-out imports and strings don't count; a multi-line import's closing line and a require declaration do.
  for (const line of ['/*\nimport { a } from "fixture";\n*/', '// import { a } from "fixture";', '/* import { a } from "fixture"; */', 'const s = \'import { a } from "fixture"\';']) {
    assert.match(readmeProblems(good.replace("import { a } from 'fixture';", line), manifest).join(), /no import from "fixture"/, line);
  }
  // Imports inside a template literal don't count; a string holding a comment opener doesn't hide a real import.
  assert.match(readmeProblems(good.replace("import { a } from 'fixture';", 'const s = `\nimport { a } from "fixture";\n`;'), manifest).join(), /no import from "fixture"/);
  assert.deepEqual(readmeProblems(good.replace("import { a } from 'fixture';", "const open = '/*';\nimport { a } from 'fixture';\nconst close = '*/';"), manifest), []);
  // An unclosed HTML comment hides the rest of the README.
  assert.match(readmeProblems(good.replace('## Packages', '<!--\n## Packages'), manifest).join(), /leaves an HTML comment open/);
  for (const line of ['} from "fixture";', "const { a } = require('fixture');", "import 'fixture';"]) {
    assert.deepEqual(readmeProblems(good.replace("import { a } from 'fixture';", line), manifest), [], line);
  }
  // Prose mentions don't count as the install or import.
  assert.match(readmeProblems(['# fixture', 'Run npm install fixture.', '## Packages'].join('\n'), { name: 'fixture', exports: {} }).join(), /no `npm install fixture`/);
  // A package whose exports are all subpaths is imported through one of them; the bare name alone doesn't resolve.
  const subpaths = { name: 'fixture', exports: { './operator': './operator.js' } };
  assert.deepEqual(readmeProblems(good.replace("from 'fixture'", "from 'fixture/operator'"), subpaths), []);
  assert.match(readmeProblems(good, subpaths).join(), /no import from "fixture\/<subpath>"/);
  assert.match(readmeProblems(good.replace("from 'fixture'", "from 'fixture-other/operator'"), subpaths).join(), /no import from "fixture\/<subpath>"/);
  // Only a subpath the package exports counts (exactly, or through a "*" pattern).
  assert.match(readmeProblems(good.replace("from 'fixture'", "from 'fixture/no-such-export'"), subpaths).join(), /no import from "fixture\/<subpath>"/);
  const patterns = { name: 'fixture', exports: { './core/*': './core/*.js' } };
  assert.deepEqual(readmeProblems(good.replace("from 'fixture'", "from 'fixture/core/errors'"), patterns), []);
  assert.match(readmeProblems(good.replace("from 'fixture'", "from 'fixture/core'"), patterns).join(), /no import from "fixture\/<subpath>"/);
  assert.equal(exportsSubpath({ './a/*.js': './a/*.js' }, './a/b.js'), true);
  assert.equal(exportsSubpath({ './a/*.js': './a/*.js' }, './a/.js'), false);
  // Node's precedence: an exact key beats a pattern, the longer pattern prefix wins, and a null target blocks the path.
  const blocked = { './operators/*': './dist/operators/*.js', './operators/private': null, './operators/internal/*': null };
  assert.equal(exportsSubpath(blocked, './operators/public'), true);
  assert.equal(exportsSubpath(blocked, './operators/private'), false);
  assert.equal(exportsSubpath(blocked, './operators/internal/x'), false);
  // Conditional targets resolve as Node does for the import form: the first matching condition decides.
  const conditional = { name: 'fixture', exports: { './operator': { import: null, default: './operator.js' } } };
  assert.match(readmeProblems(good.replace("import { a } from 'fixture';", "import { a } from 'fixture/operator';"), conditional).join(), /no import from "fixture\/<subpath>"/);
  assert.deepEqual(readmeProblems(good.replace("import { a } from 'fixture';", "const { a } = require('fixture/operator');"), conditional), []);
  const requireOnly = { name: 'fixture', exports: { './operator': { require: './operator.cjs' } } };
  assert.match(readmeProblems(good.replace("import { a } from 'fixture';", "import { a } from 'fixture/operator';"), requireOnly).join(), /no import from "fixture\/<subpath>"/);
  assert.equal(targetResolves({ types: './o.d.ts', import: './o.js' }, IMPORT_CONDITIONS), true);
  assert.equal(targetResolves(['./o.js', null], IMPORT_CONDITIONS), true);
  // Arrays follow Node: a later entry can resolve after a null one; an empty array, or one whose entries block or match
  // nothing, blocks.
  assert.equal(targetResolves([null, './o.js'], IMPORT_CONDITIONS), true);
  assert.equal(targetResolves({ node: [], default: './o.js' }, IMPORT_CONDITIONS), false);
  assert.equal(targetResolves({ node: [null, { browser: './b.js' }], default: './o.js' }, IMPORT_CONDITIONS), false);
  assert.equal(targetResolves([{ browser: './b.js' }, './o.js'], IMPORT_CONDITIONS), true);
  // A nested target that matches nothing falls through to later conditions; an explicit null stops resolution.
  assert.equal(targetResolves({ node: { browser: './b.js' }, default: './o.js' }, IMPORT_CONDITIONS), true);
  assert.equal(targetResolves({ node: { import: null }, default: './o.js' }, IMPORT_CONDITIONS), false);
  assert.equal(targetResolves({ 'node-addons': './o.js' }, IMPORT_CONDITIONS), true);
  assert.equal(targetResolves({ browser: './b.js' }, IMPORT_CONDITIONS), false);
  // The closing quote must match the opening quote of the same import form, in every form.
  for (const line of ['const op = await import("fixture/operator@oops");', 'import "fixture/operator@oops";', '} from "fixture/operator@oops";', "import { a } from 'fixture/operator@oops';"]) {
    assert.match(readmeProblems(good.replace("import { a } from 'fixture';", line), subpaths).join(), /no import from "fixture\/<subpath>"/, line);
  }
  for (const line of ['const op = await import("fixture/operator");', 'import "fixture/operator";', '} from "fixture/operator";']) {
    assert.deepEqual(readmeProblems(good.replace("import { a } from 'fixture';", line), subpaths), [], line);
  }
  // A root entry (or conditions at the top level) keeps the bare import.
  assert.match(readmeProblems(good.replace("from 'fixture'", "from 'fixture/operator'"), { name: 'fixture', exports: { '.': './i.js', './operator': './o.js' } }).join(), /no import from "fixture"/);
  assert.match(readmeProblems(good.replace("from 'fixture'", "from 'fixture/operator'"), { name: 'fixture', exports: { import: './i.js' } }).join(), /no import from "fixture"/);
});

test('run writes the README from its template, then --check passes', async t => {
  const root = checkout(t);
  const first = await run({ facades: {}, root });
  assert.deepEqual(first, { problems: [], changed: ['fixture/bare/README.md'] });
  const readme = readFileSync(path.join(root, 'fixture/bare/README.md'), 'utf8');
  assert.equal(readme, [
    GENERATED_NOTE,
    '',
    '# fixture',
    '',
    // The template's own text keeps the names it was written with.
    'Fixture does things. Its CLI is `@fixture/cli`: `npm install @fixture/cli` installs only that.',
    '',
    '## Install',
    '',
    '```bash',
    'npm install fixture',
    '```',
    '',
    '## Usage',
    '',
    '```ts',
    "import { thing } from 'fixture';",
    "import { extra } from '@fixture/core/extra';",
    '```',
    `See [the guide](${blob('fixture/docs/guide.md')}#setup).`,
    '',
    '### Commands',
    '```bash',
    'npm install --save-dev fixture',
    'npx fixture init',
    '```',
    '',
    '## Packages',
    '',
    `- \`@fixture/core\`, \`@fixture/cli\` ([source](${BASE}/tree/dev/fixture/core))`,
    '',
  ].join('\n'));
  assert.deepEqual(await run({ facades: {}, root, check: true }), { problems: [], changed: [] });
});

test('--check reports an out-of-date README, a broken rule, a missing region and a missing template', async t => {
  const root = checkout(t);
  await run({ facades: {}, root });
  write(path.join(root, 'fixture/cli/README.md'), readFileSync(path.join(root, 'fixture/cli/README.md'), 'utf8').replace('init', 'start'));
  assert.deepEqual((await run({ facades: {}, root, check: true })).problems, ['fixture/bare (fixture): README.md is out of date; run `npm run readmes:bare`']);

  // Any other README* file beside README.md would be packed by npm and could become the package's page.
  const stray = checkout(t);
  await run({ facades: {}, root: stray });
  write(path.join(stray, 'fixture/bare/README.template.md'), '# old template\n');
  assert.deepEqual((await run({ facades: {}, root: stray, check: true })).problems, [
    "fixture/bare (fixture): README.template.md sits beside README.md; npm would pack it and could show it as the package's page",
  ]);

  const noNpx = checkout(t, { template: '# fixture\n\n```bash\nnpm install fixture\n```\n\n```ts\nimport { a } from "fixture";\n```\n\n## Packages\n\n- `@fixture/core`, `@fixture/cli`\n' });
  assert.deepEqual((await run({ facades: {}, root: noNpx, check: true })).problems, [
    'fixture/bare (fixture): README shows no `npx fixture` in a code block, though the package has a command',
    "fixture/bare (fixture): front-door.template.md does not include the CLI's fixture/cli/README.md#commands (or it is empty)",
    "fixture/bare (fixture): front-door.template.md does not include the core's fixture/core/README.md#usage (or it is empty)",
    'fixture/bare (fixture): README.md is out of date; run `npm run readmes:bare`',
  ]);

  const badRegion = checkout(t, { template: '# fixture\n\n<!-- include ../core/README.md#nope -->\n' });
  assert.deepEqual((await run({ facades: {}, root: badRegion })).problems, ['fixture/bare (fixture): fixture/core/README.md has no region "nope" (<!-- region:nope --> ... <!-- endregion:nope -->)']);

  const noCliInclude = checkout(t, { template: '# fixture\n\n```bash\nnpm install fixture\nnpx fixture init\n```\n\n<!-- include ../core/README.md#usage -->\n\n## Packages\n\n- `@fixture/core`, `@fixture/cli`\n' });
  assert.deepEqual((await run({ facades: {}, root: noCliInclude })).problems, ["fixture/bare (fixture): front-door.template.md does not include the CLI's fixture/cli/README.md#commands (or it is empty)"]);

  // Another region of the CLI's README does not stand in for its commands.
  const wrongRegion = checkout(t, { template: '# fixture\n\n```bash\nnpm install fixture\nnpx fixture init\n```\n\n<!-- include ../core/README.md#usage -->\n\n<!-- include ../cli/README.md#intro -->\n\n## Packages\n\n- `@fixture/core`, `@fixture/cli`\n' });
  assert.deepEqual((await run({ facades: {}, root: wrongRegion })).problems, ["fixture/bare (fixture): front-door.template.md does not include the CLI's fixture/cli/README.md#commands (or it is empty)"]);

  // A required region left empty (markers kept) includes nothing.
  const emptyCommands = checkout(t);
  write(path.join(emptyCommands, 'fixture/cli/README.md'), '# @fixture/cli\n<!-- region:commands -->\n\n<!-- endregion:commands -->\n');
  assert.deepEqual((await run({ facades: {}, root: emptyCommands })).problems, [
    'fixture/bare (fixture): README shows no `npx fixture` in a code block, though the package has a command',
    "fixture/bare (fixture): front-door.template.md does not include the CLI's fixture/cli/README.md#commands (or it is empty)",
  ]);

  // A region holding only a comment includes nothing either.
  const commentOnly = checkout(t);
  write(path.join(commentOnly, 'fixture/cli/README.md'), '# @fixture/cli\n<!-- region:commands -->\n<!-- TODO: restore -->\n<!-- endregion:commands -->\n');
  assert.match((await run({ facades: {}, root: commentOnly })).problems.join('\n'), /does not include the CLI's fixture\/cli\/README.md#commands \(or it is empty\)/);

  // Includes must be visible, and a region must close its code blocks.
  const fenced = checkout(t, { template: '# fixture\n\n```bash\n<!-- include ../cli/README.md#commands -->\n```\n' });
  assert.match((await run({ facades: {}, root: fenced })).problems.join('\n'), /include inside a code block/);
  const commented = checkout(t, { template: '# fixture\n\n<!--\n<!-- include ../cli/README.md#commands -->\n-->\n' });
  assert.match((await run({ facades: {}, root: commented })).problems.join('\n'), /include inside a comment/);
  const openFence = checkout(t);
  write(path.join(openFence, 'fixture/cli/README.md'), '# @fixture/cli\n<!-- region:commands -->\n```bash\nnpx @fixture/cli init\n<!-- endregion:commands -->\n');
  // An unclosed fence puts the end marker inside the code block.
  assert.match((await run({ facades: {}, root: openFence })).problems.join('\n'), /marker inside a code block/);
  const openComment = checkout(t);
  write(path.join(openComment, 'fixture/cli/README.md'), '# @fixture/cli\n<!-- region:commands -->\nnpx @fixture/cli init\n<!--\n<!-- endregion:commands -->\n');
  assert.match((await run({ facades: {}, root: openComment })).problems.join('\n'), /leaves an HTML comment open/);

  // Includes start at column 0 (an indented one may be an indented code block), and code blocks stay out of blockquotes.
  const indented = checkout(t, { template: '# fixture\n\n    <!-- include ../cli/README.md#commands -->\n' });
  assert.match((await run({ facades: {}, root: indented })).problems.join('\n'), /not of the form <!-- include <path>#<region> --> at column 0/);
  const quotedTemplate = checkout(t, { template: '# fixture\n\n> ```md\n> > ```\n> [x](./x.md)\n> ```\n' });
  assert.match((await run({ facades: {}, root: quotedTemplate })).problems.join('\n'), /code block inside a blockquote/);
  const listQuoted = checkout(t, { template: '# fixture\n\n- > ```md\n  > [x](./x.md)\n' });
  assert.match((await run({ facades: {}, root: listQuoted })).problems.join('\n'), /code block inside a blockquote or on a list-marker line/);
  const quotedRegion = checkout(t);
  write(path.join(quotedRegion, 'fixture/cli/README.md'), '# @fixture/cli\n<!-- region:commands -->\n> ```bash\n> npx @fixture/cli init\n> ```\n<!-- endregion:commands -->\n');
  assert.match((await run({ facades: {}, root: quotedRegion })).problems.join('\n'), /region "commands" has a code block inside a blockquote/);

  // A stray --> in an included region is refused, not rewritten.
  const strayRegion = checkout(t);
  write(path.join(strayRegion, 'fixture/cli/README.md'), '# @fixture/cli\n<!-- region:commands -->\n```bash\nnpx @fixture/cli init\n```\nThen --> done.\n<!-- endregion:commands -->\n');
  assert.match((await run({ facades: {}, root: strayRegion })).problems.join('\n'), /region "commands" has a stray HTML comment delimiter/);

  const noTemplate = checkout(t);
  rmSync(path.join(noTemplate, 'fixture/bare/front-door.template.md'));
  assert.deepEqual((await run({ facades: {}, root: noTemplate, check: true })).problems, ['fixture/bare (fixture): has no front-door.template.md; a front-door package\'s README is generated from one']);
});

test('a README that breaks the rules is not written, and a missing facade is reported', async t => {
  const root = checkout(t);
  await run({ facades: {}, root });
  const good = readFileSync(path.join(root, 'fixture/bare/README.md'), 'utf8');
  write(path.join(root, 'fixture/core/README.md'), readFileSync(path.join(root, 'fixture/core/README.md'), 'utf8').replace('../docs/guide.md#setup', './manual%20guide.md'));
  const result = await run({ facades: {}, root });
  assert.match(result.problems.join('\n'), /not absolute after rewriting/);
  assert.deepEqual(result.changed, []);
  assert.equal(readFileSync(path.join(root, 'fixture/bare/README.md'), 'utf8'), good);
  assert.match((await run({ facades: { 'gone/facade': [] }, root, check: true })).problems.join('\n'), /FACADES lists gone\/facade/);
});

test('blank lines collapse between parts but not inside code blocks', async t => {
  const template = '# fixture\n\n\n\nIntro.\n\n```bash\nnpm install fixture\nnpx fixture init\n\n\n# after two blank lines\n```\n\n<!-- include ../core/README.md#usage -->\n\n<!-- include ../cli/README.md#commands -->\n\n## Packages\n\n- `@fixture/core`, `@fixture/cli`\n';
  const root = checkout(t, { template });
  assert.deepEqual((await run({ facades: {}, root })).problems, []);
  const readme = readFileSync(path.join(root, 'fixture/bare/README.md'), 'utf8');
  assert.match(readme, /# fixture\n\nIntro\./);
  assert.match(readme, /npx fixture init\n\n\n# after two blank lines/);
});

test('the repository\'s front-door READMEs are up to date', async () => {
  assert.deepEqual(await run({ check: true }), { problems: [], changed: [] });
});

test('targetResolves agrees with Node for the exports shapes it handles', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'bare-readme-exports-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const shapes = {
    './string': './o.js',
    './null': null,
    './array-null-first': [null, './o.js'],
    './array-null-last': ['./o.js', null],
    './array-empty-nested': { node: [], default: './o.js' },
    './array-null-unmatched': { node: [null, { browser: './o.js' }], default: './o.js' },
    './array-unmatched-first': [{ browser: './o.js' }, './o.js'],
    './nested-unmatched': { node: { browser: './o.js' }, default: './o.js' },
    './nested-null': { node: { import: null }, default: './o.js' },
    './import-null': { import: null, default: './o.js' },
    './require-only': { require: './o.js' },
    './addons': { 'node-addons': './o.js' },
    './bad-string': 'o.js',
    './bad-then-null': ['o.js', null],
    './bad-then-good': ['o.js', './o.js'],
    './bad-nested': { node: ['o.js'], default: './o.js' },
    './dotdot': './x/../o.js',
    './dotdot-first': './../o.js',
    './dot-first': '././o.js',
    './node-modules-case': './NODE_MODULES/o.js',
    './encoded-dotdot': './%2e%2e/o.js',
    './nested-dir': './sub/o.js',
  };
  mkdirSync(path.join(root, 'node_modules/pkg'), { recursive: true });
  writeFileSync(path.join(root, 'node_modules/pkg/o.js'), 'export default 1;\n');
  writeFileSync(path.join(root, 'node_modules/pkg/package.json'), JSON.stringify({ name: 'pkg', type: 'module', exports: shapes }));
  writeFileSync(path.join(root, 'probe.mjs'), 'export const resolve = specifier => import.meta.resolve(specifier);\n');
  const { resolve } = await import(pathToFileURL(path.join(root, 'probe.mjs')).href);
  for (const [subpath, target] of Object.entries(shapes)) {
    let node;
    try {
      resolve(`pkg${subpath.slice(1)}`);
      node = true;
    } catch {
      node = false;
    }
    assert.equal(targetResolves(target, IMPORT_CONDITIONS), node, subpath);
  }
});
