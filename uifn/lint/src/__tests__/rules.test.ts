import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runLint, type LintProject } from '@superfunctions/lint';
import { cssVariableName, flattenTokens, type DesignTokenTheme } from '@uifn/tokens';
import { describe, expect, it } from 'vitest';
import lightTheme from '../../../theme/src/themes/uifn-light.json';
import { createUifnPack } from '../index';
import { check, manifest, only } from './helpers';

describe('uifn/no-arbitrary-value', () => {
  it.each([
    ['text-[13px]', 'text-uifn-sm', true],
    ['w-[16px]', 'w-uifn-4', true],
    ['h-[1rem]', 'h-uifn-4', true],
    ['min-w-[8px]', 'min-w-uifn-2', true],
    ['max-h-[0.5rem]', 'max-h-uifn-2', true],
    ['rounded-t-[8px]', 'rounded-t-uifn-lg', true],
    ['p-[12px]', 'p-uifn-3', true],
    ['gap-x-[4px]', 'gap-x-uifn-1', true],
    ['space-y-[24px]', 'space-y-uifn-6', true],
    // The variants, importance, sign and modifier stay.
    ['hover:!p-[12px]', 'hover:!p-uifn-3', true],
    ['md:[&>*]:p-[12px]!', 'md:[&>*]:p-uifn-3!', true],
    ['-mt-[8px]', '-mt-uifn-2', true],
    ['mt-[-8px]', '-mt-uifn-2', true],
  ])('suggests a token for %s', (value, replacement, exact) => {
    expect(only(value)).toEqual(['no-arbitrary-value', replacement, exact]);
  });

  it.each([
    ['[padding:12px]', 'p-uifn-3, 12px'], ['[color:12px]', 'text-uifn-text-primary, oklch('],
    ['rounded-[24px]', 'rounded-uifn-xl, 12px'], ['rounded-[32px]', 'rounded-uifn-xl, 12px'],
    ['rounded-[100px]', 'rounded-uifn-xl, 12px'], ['rounded-[999px]', 'rounded-uifn-xl, 12px'],
    ['max-w-[1200px]', 'max-w-uifn-12, 48px'], ['w-[320px]', 'w-uifn-12, 48px'],
    ['text-[48px]', 'text-uifn-xl, 18px'], ['p-[0px]', 'p-uifn-1, 4px'],
    ['p-[13px]', 'p-uifn-3, 12px'], ['text-[length:17px]', 'text-uifn-lg, 16px'],
    ['size-[30px]', 'size-uifn-8, 32px'], ['rounded-[7.9px]', 'rounded-uifn-lg, 8px'],
    ['mx-[13px]', 'mx-uifn-3, 12px'], ['text-[16px]/[20px]', 'text-uifn-lg, 16px'],
    ['w-[1em]', 'w-uifn-1'], ['p-[0.5em]', 'p-uifn-1'], ['text-[1em]', 'text-uifn-lg'],
    ['w-[50%]', 'w-uifn-1'], ['text-[calc(1rem+2px)]', 'text-uifn-lg'], ['h-[calc(100%-1rem)]', 'h-uifn-1'], ['w-[var(--sidebar)]', 'w-uifn-1'],
    ['font-[Inter]', 'font-uifn-mono'], ['font-[450]', 'font-uifn-medium'], ['leading-[1.45]', 'leading-uifn-normal'],
    ['tracking-[-0.02em]', 'tracking-tight'], ['shadow-[0_1px_3px]', 'shadow-uifn-lg'],
    ['text-[var(--brand)]', 'text-uifn-text-primary'], ['text-[color:var(--brand)]', 'text-uifn-text-primary'],
    ['[color:var(--brand)]', 'text-uifn-text-primary'], ['[color:inherit]', 'text-uifn-text-primary'],
    ['text-[length:var(--size)]', 'text-uifn-lg'],
  ])('gives only an example for %s', (value, example) => {
    const findings = check(value);
    expect(findings).toHaveLength(1);
    expect(findings[0].suggestion).toBeUndefined();
    expect(findings[0].message).toContain(`such as ${example}`);
  });

  it('names the focus ring example without displaying its fallback marker', () => {
    const [finding] = check('ring-[var(--brand)]');
    expect(finding.message).toBe('Arbitrary value in ring-[var(--brand)]. Prefer a utility such as ring-uifn-focus-ring.');
  });

  it.each([
    'bg-[url(/hero.png)]', 'bg-[linear-gradient(to_right,#fff,#000)]', 'bg-[image-set(url(/a.png)_1x)]',
    'bg-[length:var(--s)]', 'bg-[position:center]', 'border-[length:var(--w)]', 'border-[3px]',
    '[font-weight:bold]', '[font-weight:var(--w)]', 'p-[-12px]', 'w-[-8px]', '-gap-[8px]', '-[margin:8px]',
    'w-[var(--uifn-spce-4)]/50',
  ])('gives no replacement for %s', (value) => {
    const findings = check(value);
    expect(findings).toHaveLength(1);
    expect(findings[0].suggestion).toBeUndefined();
    expect(findings[0].message).not.toMatch(/Use [^ ]+ instead/);
  });

  it.each(['grid-cols-[1fr_auto]', 'grid-rows-[auto_1fr]', 'aspect-[4/3]', 'z-[60]', '-translate-x-[50%]', 'translate-y-[3px]', "content-['#fff']"])(
    'allows %s for layout', (value) => expect(check(value)).toEqual([]));

  it.each(['p-4', 'p-uifn-4', 'w-1/2', '[&>*]:p-4', 'data-[size=3px]:p-4', 'h-[var(--uifn-control-size-md)]'])(
    'leaves %s alone', (value) => expect(check(value)).toEqual([]));

  it('takes another allowlist', () => {
    const options = { allowArbitrary: ['w', '[mask-type]'] };
    expect(check('w-[3px] [mask-type:luminance]', undefined, options)).toEqual([]);
    expect(only('p-[12px]', options)[1]).toBe('p-uifn-3');
    const [finding] = check('z-[60]', undefined, options);
    expect(finding.message).toBe('No token covers z-[60]. Use a named Tailwind utility, or allow z for this pack.');
    expect(finding).not.toHaveProperty('suggestion');
  });
});

describe('uifn/no-raw-color', () => {
  it.each([
    ['bg-[oklch(55%_0.18_250)]', 'bg-uifn-accent-solid', true],
  ])('suggests a token for %s', (value, replacement, exact) => {
    expect(only(value)).toEqual(['no-raw-color', replacement, exact]);
  });

  it.each([
    'bg-[#fff]', 'bg-[#ffff]', 'text-[#1A2B3C]', 'border-[#1a2b3c4d]', 'bg-[rgb(0,0,0)]',
    'bg-[rgba(0,0,0,0.5)]', 'bg-[hsl(0_0%_0%)]', 'bg-[hsla(0,0%,0%,0.5)]',
    'bg-[oklab(50%_0.1_0.1)]', 'bg-[color(display-p3_1_0_0)]', 'bg-[color:white]', '[color:black]',
    'bg-red-500', 'bg-green-50', 'text-slate-950', 'border-t-amber-300', 'from-blue-600',
    'bg-white', 'text-black', 'dark:hover:bg-red-500/50', 'bg-[oklch(55%_0.18_250)]/50',
    'shadow-black/10', 'text-white',
  ])('uses a colour example with its value for %s', (value) => {
    expect(check(value)).toEqual([expect.objectContaining({ rule: 'uifn/no-raw-color', message: expect.stringMatching(/such as [^,]+, .+/) })]);
    expect(check(value)[0].suggestion).toBeUndefined();
  });

  it('names the scrim token for a translucent black background', () => {
    expect(check('bg-black/50')[0]).toMatchObject({ message: expect.stringContaining('such as bg-uifn-overlay-scrim, ') });
    expect(check('bg-black/50')[0].suggestion).toBeUndefined();
  });

  it.each([
    ['bg-white', 'bg-uifn-surface-canvas'], ['bg-[#fff]', 'bg-uifn-surface-canvas'],
    ['text-[#fff]', 'text-uifn-text-primary'], ['border-[#fff]', 'border-uifn-border-default'],
  ])('prefers the utility role for %s', (value, example) => {
    expect(check(value)[0].message).toContain(`such as ${example}, `);
  });

  it('uses another example in the same role when the default token is missing', () => {
    const { surface, ...color } = manifest.utilities.color;
    const raised = surface.filter(({ tokenPath }) => tokenPath === 'color.surface.raised');
    const options = { manifest: { utilities: { ...manifest.utilities, color: { ...color, surface: raised } } } };
    expect(check('bg-white', undefined, options)[0].message).toContain('such as bg-uifn-surface-raised, ');
  });

  it.each([
    ['shadow-[0_8px_24px_#0003]', 'shadow-uifn-lg, '],
    ['text-[color-mix(in_srgb,#fff_50%,transparent)]', 'text-uifn-text-primary, '],
  ])('reports a mixed colour without a replacement for %s', (value, example) => {
    const found = check(value);
    expect(found.map(({ rule, suggestion }) => [rule, suggestion])).toEqual([['uifn/no-raw-color', undefined]]);
    expect(found[0].message).toContain(`such as ${example}`);
  });

  it.each(['font-black', 'bg-uifn-surface-canvas', 'bg-current', 'bg-transparent', 'whitespace-nowrap', 'mix-blend-color'])(
    'leaves %s alone', (value) => expect(check(value)).toEqual([]));

  it('does not take an address or a quoted text for a colour', () => {
    expect(check(`bg-[url(#abc)] content-['rgb(0,0,0)']`, 'no-raw-color')).toEqual([]);
  });
});

describe('uifn/token-misuse', () => {
  it.each([
    ['bg-[var(--uifn-color-surface-canvas)]', 'bg-uifn-surface-canvas', true],
    ['border-b-[var(--uifn-color-border-strong)]', 'border-b-uifn-border-strong', true],
    ['from-[var(--uifn-color-accent-solid)]', 'from-uifn-accent-solid', true],
    ['p-[var(--uifn-space-3)]', 'p-uifn-3', true],
    ['text-[length:var(--uifn-typography-size-sm)]', 'text-uifn-sm', true],
  ])('suggests what the manifest allows for %s', (value, replacement, exact) => {
    expect(only(value)).toEqual(['token-misuse', replacement, exact]);
  });

  it.each([
    'p-uifn-lg', 'bg-bgs1', 'text-uifn-fgs1', 'bg-[var(--aps1)]', 'text-[var(--uifn-ccs1)]',
    'p-[var(--uifn-space-3,12px)]', 'bg-[var(--uifn-color-surface-raised,#fff)]',
    'border-[var(--uifn-color-border-strong,#ccc)]', 'text-[var(--uifn-color-text-muted,#666)]',
    'bg-[var(--uifn-brand-new-thing-entirely)]', '[background:var(--uifn-color-surface-canvas)]',
    'text-[var(--uifn-typography-size-sm)]', '-w-[var(--uifn-space-4)]', 'shadow-[var(--uifn-color-accent-solid)]',
    '[color:var(--uifn-color-text-muted)]', 'bg-[var(--uifn-color-text-primary)]', 'bg-uifn-text-primary',
    'bg-[var(--uifn-color-surfce-raised)]', 'outline-[var(--uifn-color-focus-ring)]', 'ring-[var(--uifn-color-focus-ring)]',
    'shadow-[color:var(--uifn-color-accent-solid)]', 'shadow-[color:var(--uifn-color-border-strong)]',
    'drop-shadow-[var(--uifn-color-surface-canvas)]', 'drop-shadow-[color:var(--uifn-color-surface-canvas)]',
    'text-uifn-accent-emphasis', 'hover:text-uifn-danger-border/80', 'text-[var(--uifn-color-danger-emphasis)]',
    'h-[var(--uifn-control-size-mdd)]', 'top-[var(--uifn-spce-2)]',
    'h-[calc(var(--uifn-control-size-md)-var(--uifn-control-size-m))]',
  ])('gives one token-misuse finding without a replacement for %s', (value) => {
    expect(check(value).map(({ rule, suggestion }) => [rule, suggestion])).toEqual([['uifn/token-misuse', undefined]]);
  });

  it.each([
    ['grid-cols-[1fr_var(--uifn-spce-4)]', '--uifn-spce-4', undefined],
    ['w-[calc(100%_-_var(--uifn-spce-4))]', '--uifn-spce-4', 'w-uifn-4, 16px'],
    ['p-[0_var(--uifn-spce-2)]', '--uifn-spce-2', 'p-uifn-2, 8px'],
    ['shadow-[0_0_0_1px_var(--uifn-colr-border-strong)]', '--uifn-colr-border-strong', 'shadow-uifn-lg, '],
    ['w-[calc(100%-var(--uifn-spce-4))]', '--uifn-spce-4', 'w-uifn-4, 16px'],
    ['p-[var(--uifn-space-7)]', '--uifn-space-7', 'p-uifn-1, 4px'],
    ['p-[var(--uifn-space-10)]', '--uifn-space-10', 'p-uifn-1, 4px'],
    ['gap-[var(--uifn-space-16)]', '--uifn-space-16', 'gap-uifn-1, 4px'],
  ])('reports the unknown variable in %s', (value, name, example) => {
    const [finding, ...rest] = check(value);
    expect(rest).toEqual([]);
    expect(finding).toMatchObject({ rule: 'uifn/token-misuse', message: expect.stringContaining(`${name} is not a UIfn token.`) });
    expect(finding.suggestion).toBeUndefined();
    if (example) expect(finding.message).toContain(`such as ${example}`);
  });

  it.each([['from', 'text-primary'], ['via', 'border-subtle'], ['to', 'text-primary']])(
    'keeps the same gradient colour for %s', (utility, name) => {
      const value = `${utility}-[var(--uifn-color-${name})]`;
      const named = `${utility}-uifn-${name}`;
      expect(check(named)).toEqual([]);
      expect(only(value)).toEqual(['token-misuse', named, true]);
    });

  it('skips comparisons for an oversized variable and an oversized known name', () => {
    const middle = 'a'.repeat(140_000);
    const options = { knownVariables: [`--uifn-b${middle}y`, `--uifn-${'a'.repeat(194)}`] };
    expect(check(`bg-[var(--uifn-a${middle}x)]`, 'token-misuse', options)).toEqual([]);
    expect(check(`bg-[var(--uifn-${'a'.repeat(193)})]`, 'token-misuse', options)).toHaveLength(1);
  });

  it.each(['text-uifn-sm', 'text-uifn-text-primary', 'border-uifn-accent-emphasis', 'rounded-uifn-lg', 'uifn-button uifn-button--primary',
    'from-uifn-accent-solid', 'shadow-uifn-accent-solid/20', 'shadow-uifn-border-strong', 'top-[var(--uifn-space-2)]',
    'accent-uifn-accent-emphasis', 'accent-uifn-danger-border', 'inset-ring-uifn-accent-border',
    'before:content-["--uifn-brand"]', 'before:content-["var(--uifn-brand)"]'])('leaves %s alone', (value) => expect(check(value)).toEqual([]));

  it('refuses a decorative colour on text', () => {
    expect(check('text-uifn-accent-emphasis')[0].message).toContain('is for decoration only');
  });

  it('knows every variable that a theme sets and those the caller names', () => {
    const variables = flattenTokens((lightTheme as unknown as DesignTokenTheme).tokens).map(({ path }) => cssVariableName(path));
    expect(variables.length).toBeGreaterThan(50);
    const messages = (names: string[], options = {}) => check(names.map((name) => `top-[var(${name})]`).join(' '), 'token-misuse', options).map(({ message }) => message);
    expect(messages([...variables, '--uifn-surface', '--uifn-button-surface'])).toEqual([]);
    expect(messages(['--uifn-component-accent'])[0]).toContain('--uifn-component-accent is not a UIfn token.');
    expect(messages(['--uifn-component-accent'], { knownVariables: ['--uifn-component-accent'] })).toEqual([]);
    expect(messages(['--uifn-my-panel'], { knownVariables: ['--uifn-my-panel'] })).toEqual([]);
  });
});

describe('the pack', () => {
  it('offers a replacement alongside an unrelated utility', () => {
    expect(only('flex p-[12px]')).toEqual(['no-arbitrary-value', 'p-uifn-3', true]);
  });

  it('reports where a class is, also when the source was decoded', () => {
    const offsets = Array.from({ length: 10 }, (_, index) => 100 + index * 2);
    expect(check([{ value: 'a p-[12px]', index: 100, offsets }]).map(({ match, index }) => [match, index])).toEqual([['p-[12px]', 104]]);
    expect(check([{ value: 'a p-[12px]', index: 7 }])[0].index).toBe(9);
  });

  it('gives findings with an exact suggestion through runLint', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'uifn-lint-'));
    try {
      const file = join(cwd, 'a.ts');
      await writeFile(file, [
        "const a = 'flex p-[12px]';",
        'const b = `flex hover:bg-${a} p-2`;',
        String.raw`const c = "flex\t[&[data-state=\"open\"]]:p-[12px]";`,
        String.raw`const d = "flex\tp-[12px]";`,
      ].join('\n'));
      const project: LintProject = { cwd, scopes: [], walkFiles: async () => [file], localWorktreeLock: undefined };
      const pack = createUifnPack({ manifest, classes: (source) => source.facet('strings') });
      const findings = await runLint({ project, packs: [pack] });
      expect(findings).toMatchObject([
        { rule: 'uifn/no-arbitrary-value', pack: 'uifn', line: 1, column: 17, match: 'p-[12px]', suggestion: { replacement: 'p-uifn-3', exact: true } },
        { rule: 'uifn/require-static-classes', line: 2, column: 17, match: 'hover:bg-${a}' },
        { rule: 'uifn/no-arbitrary-value', line: 3, column: 18, match: String.raw`[&[data-state=\"open\"]]:p-[12px]` },
        { rule: 'uifn/no-arbitrary-value', line: 4, column: 18, match: 'p-[12px]', suggestion: { replacement: 'p-uifn-3', exact: true } },
      ]);
      expect(findings[1].suggestion).toBeUndefined();
      expect(findings[2].suggestion).toBeUndefined();
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });
});

describe('time', () => {
  const size = 1_000_000;
  const fill = (part: string | ((index: number) => string)) => {
    let text = '';
    for (let index = 0; text.length < size; index++) text += typeof part === 'string' ? part : part(index);
    return text;
  };
  it.each([
    ['ordinary classes', fill('hover:bg-red-500/50 p-[13px] text-uifn-text-primary flex -mt-[8px] shadow-[0_1px_2px_#000] bg-[var(--uifn-color-surfce)] ')],
    ['distinct misspelled variables', fill((index) => `bg-[var(--uifn-color-surfac-${index})] `)],
    ['one long class', fill('a-')],
    ['one long value', `p-[${fill('_')}x]`],
    ['open brackets', fill('[')],
    ['open addresses', `bg-[${fill('url(')}]`],
    ['digits', `p-[${fill('1')}x]`],
    ['quotes and spaces', fill(`"    `)],
  ])('reads 1 MB of %s in linear time', (_, text) => {
    const started = performance.now();
    check(text);
    expect(performance.now() - started).toBeLessThan(10_000);
  }, 30_000);
});
