# @uifn/lint

A rule pack for [`@superfunctions/lint`](../../packages/lint/README.md) that keeps Tailwind classes on UIfn design tokens.

```sh
npm install --save-dev @uifn/lint @superfunctions/lint @superfunctions/project @uifn/theme-tailwind
```

The pack reads classes from source by default. Save this example as `uifn-lint.mjs` and run `node uifn-lint.mjs` from your project root.

```ts
import { formatText, runLint } from '@superfunctions/lint';
import { loadProject } from '@superfunctions/project';
import { createUifnPack } from '@uifn/lint';
import { createUtilityManifest } from '@uifn/theme-tailwind';

const pack = createUifnPack({
  manifest: createUtilityManifest('uifn-light'),
});

const project = await loadProject({ cwd: process.cwd() });
const findings = await runLint({ project, packs: [pack] });
process.stdout.write(formatText(findings));
if (findings.some(({ severity }) => severity === 'error')) process.exitCode = 1;
```

Without the last line, the script exits with 0 whatever it finds. `formatJson(findings)` from `@superfunctions/lint` gives the machine-readable form. The three `info` notes on `package.json` ask you to confirm `lint`, `project` and `uifn` in `lint.adopt` or `lint.decline`; they are not about your classes. Lint runs on macOS and Linux only.

## Source reading

The reader supports TypeScript, JavaScript, JSX, TSX, Svelte, Vue, Astro, HTML and CSS. The UIfn pack requests HTML and CSS in addition to the lint engine's default file types.

- Classes come from literal `class` and `className` attributes, including string and template literals used as attribute expressions, Svelte `class:` directives, quoted Vue `:class` strings, arrays and object keys, and CSS `@apply`.
- Configured helper calls contribute literal arguments, array items and object keys, including the class values in supported `cva` and `tv` recipe fields. In Vue, these calls are also read in bindings, event handlers and interpolations.
- Styles include quoted inline `style` declarations, inline `style={{…}}` object properties, and Svelte `style:` directives. The reader also finds `var(--uifn-…)` references in CSS, supported inline styles and Tailwind arbitrary values.

`extract(filePath, source)` from `@uifn/lint` returns `{ classes, styles }` without running any rules. It accepts an optional third argument with `classHelpers`. Entries include a zero-based source `index`, one-based `line` and `column`, and an `offsets` map when needed to locate decoded text. The pack exposes the same entries via `file.facet('classes')` and `file.facet('styles')`. Style entries distinguish declarations, which carry `property`, `valueIndex` and `literal`, from variable references. The built-in rules check the classes facet.

The reader skips comments, unrelated strings and helper calls with explicit type arguments. It does not resolve variables or evaluate arbitrary expressions that build class or custom property names.

To supply your own class entries, pass `classes: (file) => entries`. Each entry has `value` and the zero-based source `index`, plus optional `offsets` mapping each character and the end of the value to the source. For dynamically assembled classes, supply the source text or a literal with `${}` placeholders.

## Rules

| Rule | Reports | Example |
| --- | --- | --- |
| `uifn/no-arbitrary-value` | A value in brackets | `p-[12px]` becomes `p-uifn-3` |
| `uifn/no-raw-color` | A colour literal, a Tailwind palette colour, `white` or `black` | `bg-red-500` names `bg-uifn-danger-solid` as an example |
| `uifn/require-static-classes` | A class that code puts together, which Tailwind cannot find | `bg-${color}` |
| `uifn/token-misuse` | A token on the wrong utility, a `--uifn-*` variable that does not exist or has a utility of its own, a cryptic token name, or a decorative colour used for text | `from-[var(--uifn-color-text-primary)]` becomes `from-uifn-text-primary` |

A finding has a structured `suggestion: { replacement, exact: true }` when the replacement sets the same CSS property to the same value in the manifest's theme. `exact` compares the value of this class alone. Another class beside it can still win, so look at the whole list before you change it. An exact replacement preserves variants and importance. A literal colour can be exact in that theme and change in another. The pack checks that the source spelling matches before offering a replacement.

When the kind of value is clear, the message can name a token as an example and show its value, such as `p-uifn-3`, 12px. The pack compares px and rem and shows their pixel equivalents using a 16px root. For raw colours it prefers a token for the utility's usual role after checking for an exact value. Other examples use the nearest comparable value when available and a named token of the same kind otherwise. Letter spacing examples use built-in Tailwind names. Variable names over 200 characters are skipped during typo lookup.

`require-static-classes` applies the same check as `assertSafeTailwindClassFragments()` in `@uifn/theme-tailwind`. The rule also reports a `+` outside arbitrary values, template literals, and `${}` when class names are complete, as in `[&+p]:mt-2` or `` `flex ${className}` ``. Join complete names with a helper instead: `cn('flex', className)`. It does not report `concat` or `join`.

## Options

`createUtilityManifest()` from `@uifn/theme-tailwind` makes the manifest, so call it. It takes `'uifn-light'` (the default), `'uifn-dark'`, `'uifn-high-contrast-light'`, `'uifn-high-contrast-dark'` or your own theme object.

| Option | Default | Meaning |
| --- | --- | --- |
| `manifest` | required | The utilities that classes may use |
| `classes` | Built-in reader | Replaces the classes facet with your own reader |
| `classHelpers` | `cn`, `clsx`, `classnames`, `cva`, `tv`, `twMerge` | Replaces the helper names used by the built-in reader. Pass `[]` to skip helper calls |
| `allowArbitrary` | `LAYOUT_UTILITIES`: `grid-cols`, `grid-rows`, `aspect`, `z`, `translate-*`, `content` | Utilities that may have a value in brackets. Your list replaces the default. Write an arbitrary property as `[mask-type]` |
| `knownVariables` | `[]` | Additional `--uifn-*` variables the app uses |

Include documented UIfn component variables that your app uses in `knownVariables`. For example, pass `knownVariables: ['--uifn-component-accent']`.

The Tailwind preset registers the colour utilities only. The Tailwind 4 CSS from `themeToTailwind4Css()` also registers sizes, spacing, radii and shadows. Neither registers line height (`leading-uifn-*`) or font weight (such as `font-uifn-semibold`), and the preset has no `/50` forms of UIfn colours. Register a utility in your theme before you use a replacement that needs it.
