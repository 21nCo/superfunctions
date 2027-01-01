import { describe, expect, it } from 'vitest';
import { createUifnPack, extract } from '../index';
import { manifest } from '../__tests__/helpers';
import type { LintFile } from '@superfunctions/lint';

const helperSource = `
const group = cn('p-1', ['p-2', ['p-3']], { 'p-4': ready, hidden: !ready, 'p-5': check('unrelated') });
const more = clsx('p-6', classnames('p-7')); const merge = twMerge('p-8', group);
const choices = cva('p-9', {
  variants: { space: { compact: 'p-10' } },
  compoundVariants: [{ space: 'compact', className: ['p-11'] }], defaultVariants: { space: 'compact' }
});
const slots = tv({ base: 'p-12', slots: { icon: 'p-13' },
  variants: { scale: { big: 'p-14' } }, compoundSlots: [{ slots: ['icon'], class: 'p-15' }]
});
// cn('comment')
/* clsx('comment') */
const prose = "Try cn('p-50') or https://example.test/class=hidden";
const pattern = /cn('p-51')/;
const classes = 'p-52';
`;

function values(file: string, source: string) {
  const found = extract(file, source);
  return { classes: found.classes.map(entry => entry.value), styles: found.styles };
}

describe('class helpers', () => {
  const wrappers = {
    ts: String, tsx: String, js: String, jsx: String,
    svelte: (text: string) => `<script lang="ts">${text}</script>`,
    vue: (text: string) => `<script setup>${text}</script>`,
    astro: (text: string) => `---\n${text}---\n<div />`,
    html: (text: string) => `<script>${text}</script>`,
  };

  it.each(Object.entries(wrappers))('reads configured helper sites in .%s', (extension, wrap) => {
    expect(values(`fixture.${extension}`, wrap(helperSource)).classes).toEqual([
      'p-1', 'p-2', 'p-3', 'p-4', 'hidden', 'p-5', 'p-6', 'p-7', 'p-8',
      'p-9', 'p-10', 'p-11', 'p-12', 'p-13', 'p-14', 'p-15',
    ]);
  });

  it.each(Object.entries(wrappers))('locates arbitrary-value variables in helper calls in .%s', (extension, wrap) => {
    const source = wrap("cn('p-1\\ntext-[color:var(--uifn-text)]', 'bg-red-500/[var(--uifn-opacity)]');\n");
    expect(values(`fixture.${extension}`, source).styles).toMatchObject([
      { kind: 'variable', value: '--uifn-text', index: source.indexOf('--uifn-text') },
      { kind: 'variable', value: '--uifn-opacity', index: source.indexOf('--uifn-opacity') },
    ]);
  });

  it('uses the configured helper names', () => {
    const source = "cn('hidden'); joinClasses(['p-2']); notJoinClasses('p-4')";
    expect(extract('fixture.ts', source, { classHelpers: ['joinClasses'] }).classes.map(({ value }) => value)).toEqual(['p-2']);
    expect(extract('fixture.ts', source, { classHelpers: [] }).classes).toEqual([]);
  });

  it('maps the cooked literal back to the original source', () => {
    const [entry] = extract('fixture.js', String.raw`clsx('p-1\np-2')`).classes;
    expect(entry).toMatchObject({ value: 'p-1\np-2', index: 6, line: 1, column: 7, offsets: [6, 7, 8, 9, 11, 12, 13, 14] });
  });

  it('finds helper calls in template substitutions while skipping literal prose', () => {
    const source = "const banner = `Skip cn('prose'), keep ${cn('p-3', `p-${gap}`)}`;";
    expect(values('fixture.ts', source).classes).toEqual(['p-3', 'p-${}']);
  });

  it('reads result branches and shorthand keys without reading conditions', () => {
    const source = `cn(has('ignore') ? 'p-1' : 'p-2', [(open && 'p-3'), fallback || 'p-4', prop ?? 'p-5'], { hidden })`;
    expect(extract('fixture.ts', source).classes).toMatchObject(
      ['p-1', 'p-2', 'p-3', 'p-4', 'p-5', 'hidden'].map(value => ({ value, index: source.indexOf(value) })),
    );
  });

  it('reads variant and compound variant slot values from tv', () => {
    const source = `tv({ slots: { icon: 'p-1' }, variants: { tone: { danger: { icon: 'p-2' } } },
      compoundVariants: [{ tone: 'danger', className: { icon: ['p-3'], base: 'p-4' } }] })`;
    expect(values('fixture.ts', source).classes).toEqual(['p-1', 'p-2', 'p-3', 'p-4']);
  });

  it('treats the first object passed to cva as a class value', () => {
    const source = "cva({ hidden, 'p-1': check('ignore') }, { variants: { size: { small: 'p-2' } } })";
    expect(values('fixture.ts', source).classes).toEqual(['hidden', 'p-1', 'p-2']);
  });

  it.each(['ts', 'tsx'])('skips class helpers with written type arguments in .%s', extension => {
    const source = `cva<{ tone: Record<string, string> }>('bg-red-500', { variants: { tone: { danger: 'p-[12px]' } } });
      cn<() => 'ignore', ['also-ignore']>('p-3'); cn<string>('p-1');`;
    expect(values(`fixture.${extension}`, source).classes).toEqual([]);
  });

  it.each([
    'const show = cn < 2 || width > ("p-[12px]").length;',
    'const show = cn < 2 ? width > ("p-[12px]").length : false;',
  ])('skips comparisons that resemble typed helper calls in %s', source => {
    expect(values('fixture.ts', source).classes).toEqual([]);
  });

  it('reads direct optional helpers in JSX expressions', () => {
    const source = "<p className={cn?.('p-1', cn?.<string>('p-2'), obj?.cn('ignore'))} />";
    expect(extract('fixture.tsx', source).classes).toMatchObject([{ value: 'p-1', index: source.indexOf('p-1') }]);
  });

  it.each([
    "cva('grid', { variants: { cols: { 1: 'p-1', 2: 'p-2' } } })",
    "tv({ variants: { cols: { 1: { icon: 'p-1' }, 2: { icon: 'p-2' } } } })",
  ])('reads numeric variant keys in %s', source => {
    expect(extract('fixture.ts', source).classes.slice(-2)).toMatchObject(
      ['p-1', 'p-2'].map(value => ({ value, index: source.indexOf(value) })),
    );
  });

  it('reads deeply nested conditional results without rescanning their true branches', () => {
    const nested = 12_000;
    const source = "cn(" + 'on ? '.repeat(nested) + "'p-1'" + " : 'p-2'".repeat(nested) + ')';
    const start = performance.now();
    const { classes } = extract('fixture.ts', source);
    expect(classes).toHaveLength(nested + 1);
    expect(classes[0]).toMatchObject({ value: 'p-1' });
    expect(performance.now() - start).toBeLessThan(2_000);
  });
});

describe('markup sites', () => {
  it.each(['jsx', 'tsx', 'svelte', 'astro'])('reads quoted and expression class attributes in .%s', extension => {
    const source = '<div class="p-1" className={\'p-2\'} title="class=hidden" data-class="hidden">' +
      '<span className={`m-\n\t${amount} p-3`} />' +
      '<p class={clsx("p-4", ["p-5"])} />' +
      '</div>';
    const file = `fixture.${extension}`;
    const classes = extract(file, source).classes;
    expect(classes.map(({ value }) => value)).toEqual(['p-1', 'p-2', 'm-\n\t${} p-3', 'p-4', 'p-5']);
    const template = classes[2];
    expect(template.index).toBe(source.indexOf('m-'));
    expect(template.offsets?.[template.value.indexOf('p-3')]).toBe(source.indexOf('p-3'));
  });

  it.each(['html', 'vue'])('reads literal attributes in .%s and ignores other attributes and prose', extension => {
    const source = '<!-- <div class="hidden"> --><div title=class data-lead=class data-class="hidden"' +
      ' class="p-1" className=\'p-2\'>cn("prose") and class="hidden" <a href="https://example.test/class=hidden"></a></div>';
    expect(values(`fixture.${extension}`, source).classes).toEqual(['p-1', 'p-2']);
  });

  it.each(['html', 'vue', 'svelte', 'astro'])('decodes class attribute references in .%s', extension => {
    const source = '<div class="p-1&#32;bg-red-500 p-&lsqb;12px&rsqb;" />';
    const [entry] = extract(`fixture.${extension}`, source).classes;
    expect(entry.value).toBe('p-1 bg-red-500 p-[12px]');
    expect(entry.offsets?.[entry.value.indexOf('bg')]).toBe(source.indexOf('bg'));
    expect(entry.offsets?.[entry.value.indexOf('[')]).toBe(source.indexOf('&lsqb;'));
  });

  it.each(['jsx', 'tsx'])('decodes only supported class attribute references in .%s', extension => {
    const source = '<div className="p-1&#32;bg-red-500 p-&#91;12px&#93; p-&lsqb;8px&rsqb; &eacute;&lang;&rang;" />';
    const [entry] = extract(`fixture.${extension}`, source).classes;
    expect(entry.value).toBe('p-1 bg-red-500 p-[12px] p-&lsqb;8px&rsqb; é\u2329\u232a');
    expect(entry.offsets?.[entry.value.indexOf('bg')]).toBe(source.indexOf('bg'));
    expect(entry.offsets?.[entry.value.indexOf('[')]).toBe(source.indexOf('&#91;'));
    expect(entry.offsets?.[entry.value.indexOf('&lsqb;')]).toBe(source.indexOf('&lsqb;'));
  });

  it('decodes Vue class bindings in one pass and maps escaped values back to source', () => {
    const source = String.raw`<div :class="[&quot;p-&lsqb;12px&rsqb;\ntext-red-500&quot;, &apos;p-&amp;lsqb;8px&apos;]" />`;
    const [first, second] = extract('fixture.vue', source).classes;
    expect(first.value).toBe('p-[12px]\ntext-red-500');
    expect(first.offsets?.[first.value.indexOf('[')]).toBe(source.indexOf('&lsqb;'));
    expect(first.offsets?.[first.value.indexOf('text-')]).toBe(source.indexOf('text-'));
    expect(second.value).toBe('p-&lsqb;8px');
  });

  it('uses decoded whitespace between Svelte class fragments', () => {
    const source = `<p class="p-1&#32;{ready ? 'p-2' : 'p-3'}&#32;p-4" />`;
    expect(extract('fixture.svelte', source).classes).toMatchObject(
      ['p-1', 'p-2', 'p-3', 'p-4'].map(value => ({ value, index: source.indexOf(value) })),
    );
  });

  it('reads Svelte classes inside each and if blocks with exact locations', () => {
    const source = [
      '{#each rows as row}',
      '  {#if row.show}',
      '    <p class={`p-3',
      '      p-${row.size}`} class:hidden={!row.active} class:block>{/* cn("ignored") <p class="ignored"/> */}</p>',
      '  {/if}',
      '{/each}',
    ].join('\n');
    const [template, hidden, block] = extract('fixture.svelte', source).classes;
    expect(template).toMatchObject({ value: 'p-3\n      p-${}', line: 3, column: 16 });
    expect(template.offsets?.[template.value.indexOf('p-', 1)]).toBe(source.indexOf('p-${'));
    expect(hidden).toMatchObject({ value: 'hidden', line: 4, column: 29 });
    expect(block).toMatchObject({ value: 'block', line: 4, column: 56 });
  });

  it('reads Vue :class literals, arrays, and object keys without reading conditions', () => {
    const source = `<template>
<div :class="'p-1'" />
<div :class="['p-2', ['p-3'], { 'p-4': on, hidden: misses('prose') }]" />
<div :class="{ block: on, 'p-5': off }" />
<div :class="classes" />
</template>`;
    const classes = extract('fixture.vue', source).classes;
    expect(classes.map(({ value }) => value)).toEqual(['p-1', 'p-2', 'p-3', 'p-4', 'hidden', 'block', 'p-5']);
    expect(classes[3]).toMatchObject({ value: 'p-4', index: source.indexOf('p-4'), line: 3 });
  });

  it('skips tag-like text inside Vue interpolation strings and comments', () => {
    const source = `{{ /* <i class="not-a-tag" /> */ ({ text: '<style>@apply ignored;</style>' }).text }}
      <span class="p-1" />`;
    expect(values('fixture.vue', source)).toEqual({ classes: ['p-1'], styles: [] });
  });

  it.each(['svelte', 'astro'])('reads adjacent closing slashes in unquoted .%s tags', extension => {
    const source = '<img class=p-1/><script src=./test.js/><style data-name=test/><span class="p-2" />';
    expect(values(`fixture.${extension}`, source).classes).toEqual(['p-1', 'p-2']);
  });

  it('excludes JSX text, comment expressions, and unrelated string contents', () => {
    const source = `const prose = "<p class='hidden' />";
export const page = <main title="cn('hidden')">
  Don't write className="hidden" or cn('prose').
  {/* <p class="hidden" /> */}
  <p className={classes} />
  <p className={'p-3'} />
</main>;`;
    expect(values('fixture.tsx', source).classes).toEqual(['p-3']);
  });

  it('skips JSX tag comments and reads the following attribute', () => {
    const source = '<p /* class="ignored" */ // className="ignored"\n className="p-3" />';
    expect(values('fixture.tsx', source).classes).toEqual(['p-3']);
  });

  it.each(['js', 'cjs', 'mjs'])('reads JSX class and style attributes in .%s', extension => {
    const source = `const smaller = x < y; const prose = "<p class='ignore' />";
      export const Button = () => <button className="p-2" style={{ color: 'red' }}>
        <span className={'p-3'} style="width: 4px" /><span className={\`p-4 gap-${'${size}'}\`} />
      </button>;`;
    const found = values(`fixture.${extension}`, source);
    expect(found.classes).toEqual(['p-2', 'p-3', 'p-4 gap-${}']);
    expect(found.styles).toMatchObject([{ property: 'color', literal: true }, { property: 'width', literal: true }]);
  });

  it('reads Svelte quoted expressions with matching inner quotes and skips their comments', () => {
    const source = `<div class="p-1 { /* ignore */ on ? "p-2" : "p-3" } p-4" className="{'p-5'}" />`;
    expect(extract('fixture.svelte', source).classes).toMatchObject(
      ['p-1', 'p-2', 'p-3', 'p-4', 'p-5'].map(value => ({ value, index: source.indexOf(value) })),
    );
  });

  it('joins adjacent Svelte class fragments and keeps their offsets', () => {
    const source = `<div class="p-{'[12px]'} bg-{/* ignore */ tone}-500 w-[{size}px] {on ? 'block' : 'hidden'}" />`;
    const { classes } = extract('fixture.svelte', source);
    expect(classes).toMatchObject([
      { value: 'p-[12px]', index: source.indexOf('p-') },
      { value: 'bg-${}-500', index: source.indexOf('bg-') },
      { value: 'w-[${}px]', index: source.indexOf('w-') },
      { value: 'block', index: source.indexOf('block') },
      { value: 'hidden', index: source.indexOf('hidden') },
    ]);
    expect(classes[0].offsets?.[2]).toBe(source.indexOf('[12px]'));
    expect(classes[1].offsets?.[6]).toBe(source.indexOf('-500'));
  });

  it('uses configured class helpers inside Vue bindings and keeps shorthand class keys', () => {
    const source = `<div :class="[combine('p-1', ['p-2'], { 'p-3': on }), { hidden }, cn('ignore')]" />`;
    expect(extract('fixture.vue', source, { classHelpers: ['combine'] }).classes).toMatchObject(
      ['p-1', 'p-2', 'p-3', 'hidden'].map(value => ({ value, index: source.indexOf(value) })),
    );
  });

  it('reads configured helpers in Vue template expressions with original offsets', () => {
    const source = String.raw`<SearchBox
  :input-class="combine(&quot;p-&lsqb;12px&rsqb;\ntext-red-500&quot;)"
  v-bind:label="combine('p-2')"
  :compact=combine(&apos;p-3&apos;)
  :class="['p-4', combine('p-5')]"
  :style="{ color: combine('p-6') }"
  @click="active = combine('p-7')"
  v-on:focus="active = combine('p-8')"
  title="combine('ignore')"
  :other="cn('ignore')"
  style="width: 4px"
>{{ combine('p-9') }}</SearchBox>`;
    const { classes, styles } = extract('fixture.vue', source, { classHelpers: ['combine'] });
    const expected = ['p-[12px]\ntext-red-500', 'p-2', 'p-3', 'p-4', 'p-5', 'p-6', 'p-7', 'p-8', 'p-9'];
    expect(classes.map(({ value }) => value)).toEqual(expected);
    expect(classes).toMatchObject([
      { index: source.indexOf('p-&lsqb;'), line: 2, column: 31 },
      ...expected.slice(1).map(value => ({ index: source.indexOf(value) })),
    ]);
    expect(classes[0].offsets?.[2]).toBe(source.indexOf('&lsqb;'));
    expect(classes[0].offsets?.[classes[0].value.indexOf('text-')]).toBe(source.indexOf('text-'));
    expect(styles).toHaveLength(1);
    expect(styles[0]).toMatchObject({ kind: 'declaration', property: 'width', literal: true });
  });

  it.each(['svelte', 'vue', 'astro'])('reads children of capitalized components in .%s', extension => {
    const source = '<Title><span class="p-2" /></Title><title><span class="ignore" /></title>';
    expect(values(`fixture.${extension}`, source).classes).toEqual(['p-2']);
  });

  it('handles native raw-text names case-insensitively in HTML', () => {
    const source = '<TITLE><span class="ignore" /></TITLE><span class="p-2" />';
    expect(values('fixture.html', source).classes).toEqual(['p-2']);
  });

  it('reads standalone template attributes in Astro', () => {
    const source = '<div class=`p-2 gap-${size} p-3` style="width: 4px" />';
    const found = extract('fixture.astro', source);
    expect(found.classes).toMatchObject([{ value: 'p-2 gap-${} p-3', index: source.indexOf('p-2') }]);
    expect(found.styles).toMatchObject([{ property: 'width' }]);
  });

  it('keeps class templates and sibling styles on Astro tags inside expressions', () => {
    const source = '{items.map(() => <div class=`p-[12px]` style="width: 4px" />)}';
    expect(extract('fixture.astro', source)).toMatchObject({
      classes: [{ value: 'p-[12px]', index: source.indexOf('p-[') }],
      styles: [{ property: 'width', literal: true, valueIndex: source.indexOf('4px') }],
    });
  });

  it('reads Astro void elements and skips HTML comments inside expressions', () => {
    const source = '<ul>{items.map(i => <li class="p-1"><br class="p-2"><!-- <p class="ignore" /> -->' +
      '<span class="p-3">{i}</span></li>)}</ul><p class="p-4" />';
    expect(values('fixture.astro', source).classes).toEqual(['p-1', 'p-2', 'p-3', 'p-4']);
  });

  it('keeps later Astro markup when expression tags cannot be read', () => {
    const source = '<ul>{items.map(i => <li class="ignore"><span></li>)}</ul><p class="p-2" />';
    expect(values('fixture.astro', source).classes).toEqual(['p-2']);
  });

  it('scans blank-heavy Astro files without retrying the frontmatter search', () => {
    const source = '\n'.repeat(1_048_576) + '<p class="p-2" />';
    const start = performance.now();
    expect(extract('fixture.astro', source).classes).toMatchObject([{ value: 'p-2', line: 1_048_577 }]);
    expect(performance.now() - start).toBeLessThan(4_000);
  });
});

describe('style sites', () => {
  it.each(['html', 'tsx', 'jsx', 'svelte', 'vue', 'astro'])('reads style strings in .%s', extension => {
    const source = `<div style="color: var(--uifn-color); content: 'ignore; var(--uifn-prose)'; width: 8px" />`;
    const { styles } = values(`fixture.${extension}`, source);
    expect(styles).toMatchObject([
      { kind: 'declaration', property: 'color', value: 'color: var(--uifn-color)', valueIndex: source.indexOf('var('), literal: true },
      { kind: 'variable', value: '--uifn-color', index: source.indexOf('--uifn-color') },
      { kind: 'declaration', property: 'content' },
      { kind: 'declaration', property: 'width' },
    ]);
  });

  it.each(['tsx', 'jsx', 'astro', 'svelte'])('reads inline style objects in .%s', extension => {
    const source = '<div style={{color: "var(--uifn-color)", backgroundColor: colors.active, lineHeight: 1.5, ' +
      '"--local": make("prose", { color: "nested" })}} />';
    const { styles } = values(`fixture.${extension}`, source);
    expect(styles).toMatchObject([
      { kind: 'declaration', property: 'color', value: 'color: "var(--uifn-color)"', literal: true },
      { kind: 'variable', value: '--uifn-color', index: source.indexOf('--uifn-color') },
      { kind: 'declaration', property: 'backgroundColor', literal: false },
      { kind: 'declaration', property: 'lineHeight', literal: true },
      { kind: 'declaration', property: '--local', literal: false },
    ]);
  });

  it('reads Svelte style directives with literal, dynamic and shorthand values', () => {
    const source = '<p style:color="var(--uifn-a)" style:background={\'var(--uifn-b)\'} style:padding|important={gap} style:font />';
    expect(values('fixture.svelte', source).styles).toMatchObject([
      { kind: 'declaration', property: 'color', literal: true, column: 10 },
      { kind: 'variable', value: '--uifn-a' },
      { kind: 'declaration', property: 'background', literal: true },
      { kind: 'variable', value: '--uifn-b' },
      { kind: 'declaration', property: 'padding', literal: false },
      { kind: 'declaration', property: 'font', literal: false },
    ]);
  });

  it.each([
    ['0.5', true],
    ['-0.5', true],
    ['+1', true],
    ['opacity / 2', false],
  ])('classifies Svelte style directive expression %s', (expression, literal) => {
    const source = `<p style:opacity={${expression}} />`;
    expect(values('fixture.svelte', source).styles).toMatchObject([
      { kind: 'declaration', property: 'opacity', literal, valueIndex: source.indexOf('{') + 1 },
    ]);
  });

  it.each(['.5', '5.', '1e3', '1E-3', '1_000', '0xff', '0b1', '0o7', '1n', '0Xf_fn', '.5_0e+1_0'])(
    'classifies the JavaScript number %s in inline styles with either sign',
    number => {
      for (const sign of ['', '+', '-']) {
        const expression = sign + number;
        const object = `<p style={{ opacity: ${expression}, width: a.b, ...rest }} />`;
        const directive = `<p style:opacity={${expression}} style:width={a.b} />`;
        for (const [path, source] of [['fixture.tsx', object], ['fixture.svelte', directive]]) {
          expect(values(path, source).styles).toMatchObject([
            { kind: 'declaration', property: 'opacity', literal: true, valueIndex: source.indexOf(expression) },
            { kind: 'declaration', property: 'width', literal: false, valueIndex: source.indexOf('a.b') },
          ]);
        }
      }
    },
  );

  it('reads variables in unquoted Svelte style directives', () => {
    const source = '<p style:color=var(--uifn-text)/>';
    expect(values('fixture.svelte', source).styles).toMatchObject([
      { property: 'color', value: 'color=var(--uifn-text)', literal: true, valueIndex: source.indexOf('var(') },
      { kind: 'variable', value: '--uifn-text', index: source.indexOf('--uifn-text') },
    ]);
  });

  it('marks unquoted Svelte style directives with interpolations dynamic', () => {
    const source = "<p style:width=calc({width + 1}px) style:color=var(--uifn-base,{on ? 'var(--uifn-active)' : color})/>";
    expect(values('fixture.svelte', source).styles).toMatchObject([
      { property: 'width', value: 'width=calc({width + 1}px)', literal: false, valueIndex: source.indexOf('calc(') },
      { property: 'color', literal: false },
      { kind: 'variable', value: '--uifn-base', index: source.indexOf('--uifn-base') },
      { kind: 'variable', value: '--uifn-active', index: source.indexOf('--uifn-active') },
    ]);
  });

  it.each([
    'style="color: var(--uifn-color-{tone}, var(--uifn-base, {fallback}))"',
    'style:color="var(--uifn-color-{tone},var(--uifn-base,{fallback}))"',
    'style:color=var(--uifn-color-{tone},var(--uifn-base,{fallback}))',
  ])('reads only complete variable names in Svelte %s', attribute => {
    const source = `<p ${attribute} />`;
    const references = extract('fixture.svelte', source).styles.filter(site => site.kind === 'variable');
    expect(references).toMatchObject([{ value: '--uifn-base', index: source.indexOf('--uifn-base') }]);
  });

  it('reads style shorthand and variable references from conditional results', () => {
    const source = `<p style={{color, background: check('var(--uifn-ignore)') ? 'var(--uifn-active)' : 'var(--uifn-muted)'}} />`;
    expect(values('fixture.jsx', source).styles).toMatchObject([
      { property: 'color', index: source.indexOf('color'), literal: false },
      { property: 'background', literal: false },
      { kind: 'variable', value: '--uifn-active', index: source.indexOf('--uifn-active') },
      { kind: 'variable', value: '--uifn-muted', index: source.indexOf('--uifn-muted') },
    ]);
  });

  it('reads literal result branches inside class and style template substitutions', () => {
    const source = "<div className={`p-2 ${on ? 'p-3' : 'p-4'}`} " +
      "style={{ color: `${on ? 'var(--uifn-color)' : 'red'}` }} />";
    const { classes, styles } = values('fixture.jsx', source);
    expect(classes).toEqual(['p-2 ${}', 'p-3', 'p-4']);
    expect(styles).toMatchObject([
      { property: 'color', literal: false },
      { value: '--uifn-color', index: source.indexOf('--uifn-color') },
    ]);
  });

  it('reads entity-escaped CSS in HTML style attributes at original offsets', () => {
    const source = '<div style="content: &quot;var(--uifn-prose)&quot;; ' +
      'width&#58; 4px&semi; color: var(&#x2d;-uifn-color)"></div>';
    expect(values('fixture.html', source).styles).toMatchObject([
      { property: 'content', value: 'content: "var(--uifn-prose)"' },
      { property: 'width', value: 'width: 4px', valueIndex: source.indexOf('4px') },
      { property: 'color', index: source.indexOf('color:') },
      { kind: 'variable', value: '--uifn-color', index: source.indexOf('&#x2d;') },
    ]);
  });

  it('decodes named and numeric HTML references without creating CSS declaration boundaries', () => {
    const source = '<p style="font-family: Caf&eacute;Sans, A&#x1f600;B; color: var(--uifn-text)">';
    expect(values('fixture.html', source).styles).toMatchObject([
      { property: 'font-family', value: 'font-family: CaféSans, A😀B', valueIndex: source.indexOf('Caf') },
      { property: 'color', index: source.indexOf('color:') },
      { kind: 'variable', value: '--uifn-text', index: source.indexOf('--uifn-text') },
    ]);
  });

  it('marks declarations with quoted Svelte expressions dynamic individually', () => {
    const source = `<p style:color="{color}" style="background: {on ? 'var(--uifn-a)' : 'var(--uifn-b)'}; width: 4px" />`;
    expect(values('fixture.svelte', source).styles).toMatchObject([
      { property: 'color', literal: false },
      { property: 'background', literal: false, valueIndex: source.indexOf('{on') },
      { value: '--uifn-a', index: source.indexOf('--uifn-a') },
      { value: '--uifn-b', index: source.indexOf('--uifn-b') },
      { property: 'width', literal: true },
    ]);
  });

  const css = `
/* @apply hidden; color: var(--uifn-ignore); */
.button {
  background-image: url(https://example.test/var--uifn-url.png);
  content: "@apply hidden; var(--uifn-prose)";
  @apply p-1 /* comment */ hover:bg-[var(--uifn-a)];
  color: var(--uifn-b, var(--uifn-c));
  @apply py-3
}
`;

  it.each(['css', 'html', 'svelte', 'vue', 'astro'])('reads CSS @apply and var() in .%s', extension => {
    const source = extension === 'css' ? css : `<style>${css}</style>`;
    const { classes, styles } = values(`fixture.${extension}`, source);
    expect(classes.map(text => text.replace(/\s+/g, ' '))).toEqual(['p-1 hover:bg-[var(--uifn-a)]', 'py-3']);
    expect(styles.map(entry => [entry.kind, entry.value, entry.index])).toEqual(
      ['--uifn-a', '--uifn-b', '--uifn-c'].map(name => ['variable', name, source.indexOf(name)]));
  });

  it('reads var() in arbitrary class values only', () => {
    const source = `<div class="text-[color:var(--uifn-a)] [padding:var(--uifn-b)] content-['var(--uifn-prose)']" />`;
    expect(values('fixture.html', source).styles).toMatchObject([
      { value: '--uifn-a', index: source.indexOf('--uifn-a') },
      { value: '--uifn-b', index: source.indexOf('--uifn-b') },
    ]);
  });

  it.each(['tsx', 'jsx', 'js', 'cjs', 'mjs', 'svelte', 'vue', 'astro'])(
    'locates arbitrary-value variables in class attributes in .%s', extension => {
      const source = '<p class="text-[color:var(&#45;-uifn-text)] bg-red-500/[var(--uifn-opacity)]" />';
      expect(values(`fixture.${extension}`, source).styles).toMatchObject([
        { kind: 'variable', value: '--uifn-text', index: source.indexOf('&#45;') },
        { kind: 'variable', value: '--uifn-opacity', index: source.indexOf('--uifn-opacity') },
      ]);
    },
  );

  it('reads variables in arbitrary values and modifiers at original source positions', () => {
    const source = '<p class="bg-[linear-gradient(var(--uifn-a),_var(--uifn-b))] ' +
      'hover:bg-red-500/&lsqb;var(&#45;-uifn-opacity_level)&rsqb;! bg-red-500/50 content-[id\\_var(--uifn-ignore)]" />';
    const names = ['--uifn-a', '--uifn-b', '--uifn-opacity_level'];
    expect(values('fixture.html', source).styles).toMatchObject(names.map((value, index) => ({
      value, index: source.indexOf(index === 2 ? '&#45;' : value),
    })));
  });
});

it('registers the default facets and preserves a custom classes callback', () => {
  const fs = { path: 'fixture.html', source: '<div class="p-1" style="color: red"></div>' };
  const pack = createUifnPack({ manifest });
  const file: LintFile = { ...fs, text: fs.source, facet: name => pack.facets![name](file) };
  expect(pack.fileExtensions).toEqual(['html', 'css']);
  expect(file.facet('classes')).toMatchObject([{ value: 'p-1' }]);
  expect(file.facet('styles')).toMatchObject([{ property: 'color' }]);
  const classes = [{ value: 'p-2', index: 0 }];
  const custom = createUifnPack({ manifest, classes: () => classes });
  expect(custom.facets?.classes(file)).toBe(classes);
  expect(custom.facets?.styles(file)).toMatchObject([{ property: 'color' }]);
});

it('processes more than a megabyte of markup and script with bounded growth', () => {
  const unit = '<div class="p-3" style:color={\'var(--uifn-text)\'}>{cn("p-2")}</div>\n';
  const run = (count: number) => {
    const source = unit.repeat(count);
    const start = performance.now();
    const result = extract('fixture.svelte', source);
    const duration = performance.now() - start;
    expect(result.classes).toHaveLength(count * 2);
    expect(result.styles).toHaveLength(count * 2);
    return duration;
  };
  run(100);
  const small = run(4_500);
  const large = run(18_000);
  expect(large).toBeLessThan(4_000);
  expect(large).toBeLessThan(small * 10 + 500);
}, 12_000);
