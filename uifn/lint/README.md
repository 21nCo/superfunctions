# @uifn/lint

A rule pack for [`@superfunctions/lint`](../../packages/lint/README.md) that keeps Tailwind classes on UIfn design tokens.

```sh
npm install --save-dev @uifn/lint @superfunctions/lint @superfunctions/project @uifn/theme-tailwind
```

The pack checks the class strings that **your** `classes` function hands over; it brings no reader of source files yet. `file.facet('strings')` reads script literals, including strings that contain no classes. It skips markup and CSS and returns each literal in a join with `+`, `concat` or `join` separately.

The example reads the `className` and `class` attributes of `.tsx` and `.jsx` files. Save it as `uifn-lint.ts` in a project whose `package.json` has `"type": "module"`, and run `node uifn-lint.ts`. It has no types of its own, so on a Node that cannot run `.ts` files, name it `uifn-lint.mjs`.

```ts
import { formatText, runLint } from '@superfunctions/lint';
import { loadProject } from '@superfunctions/project';
import { createUifnPack } from '@uifn/lint';
import { createUtilityManifest } from '@uifn/theme-tailwind';

const pack = createUifnPack({
  manifest: createUtilityManifest('uifn-light'),
  classes: (file) => {
    if (!/\.[jt]sx$/.test(file.path)) return [];
    const attributes = /\bclass(?:Name)?=(?:(["'])([^]*?)\1|\{((?:[^{}]|\{[^{}]*\})*)\})/g;
    return [...file.text.matchAll(attributes)].flatMap(({ 0: all, 2: text, 3: code, index }) => {
      const start = index + all.indexOf(text ?? code);
      // A class string, or code that puts a class together: hand over the source as it is.
      if (text !== undefined || /[+`]/.test(code)) return [{ value: text ?? code, index: start }];
      // Any other code: each string in it.
      return [...code.matchAll(/(["'])(.*?)\1/g)].map((part) => ({ value: part[2], index: start + part.index + 1 }));
    });
  },
});

const project = await loadProject({ cwd: process.cwd() });
const findings = await runLint({ project, packs: [pack] });
process.stdout.write(formatText(findings));
if (findings.some(({ severity }) => severity === 'error')) process.exitCode = 1;
```

`classes` gets a `file` (`path`, `source`, `text`, which is the source without comments, `comments` and `facet(name)`) and returns `[{ value, index, offsets? }]`: the text to check, where it starts in the source, and, when the text is not a copy of the source, where each character of it is. For a class that code puts together, return its source text: `className={'bg-' + color}` is then reported.

The example is short, not complete. It does not see classes kept in a variable or an object, or an attribute with braces nested more than one deep. In an expression with `+` or a template literal, it misses a class inside a call such as `cn(…)`.

Without the last line, the script exits with 0 whatever it finds. `formatJson(findings)` from `@superfunctions/lint` gives the machine-readable form. The three `info` notes on `package.json` ask you to confirm `lint`, `project` and `uifn` in `lint.adopt` or `lint.decline`; they are not about your classes. Lint runs on macOS and Linux only.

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
| `classes` | required | Finds the class strings of a file |
| `allowArbitrary` | `LAYOUT_UTILITIES`: `grid-cols`, `grid-rows`, `aspect`, `z`, `translate-*`, `content` | Utilities that may have a value in brackets. Your list replaces the default. Write an arbitrary property as `[mask-type]` |
| `knownVariables` | `[]` | Additional `--uifn-*` variables the app uses |

Include documented UIfn component variables that your app uses in `knownVariables`. For example, pass `knownVariables: ['--uifn-component-accent']`.

The Tailwind preset registers the colour utilities only. The Tailwind 4 CSS from `themeToTailwind4Css()` also registers sizes, spacing, radii and shadows. Neither registers line height (`leading-uifn-*`) or font weight (such as `font-uifn-semibold`), and the preset has no `/50` forms of UIfn colours. Register a utility in your theme before you use a replacement that needs it.
