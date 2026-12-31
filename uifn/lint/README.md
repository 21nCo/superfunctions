# @uifn/lint

A rule pack for [`@superfunctions/lint`](../../packages/lint/README.md) that keeps Tailwind classes on UIfn design tokens.

```sh
npm install --save-dev @uifn/lint @superfunctions/lint @superfunctions/project @uifn/theme-tailwind
```

```ts
import { formatText, runLint } from '@superfunctions/lint';
import { loadProject } from '@superfunctions/project';
import { createUifnPack } from '@uifn/lint';
import { createUtilityManifest } from '@uifn/theme-tailwind';

const pack = createUifnPack({
  manifest: createUtilityManifest('uifn-light'),
  classes: (file) => file.facet('strings'),
});

const project = await loadProject({ cwd: process.cwd() });
process.stdout.write(formatText(await runLint({ project, packs: [pack] })));
```

The `classes` function tells the pack which strings of a file hold classes. The example passes every string literal, so a sentence with a `+` in it is reported too. Pass a narrower function when your project needs one.

## Rules

| Rule | Reports | Example |
| --- | --- | --- |
| `uifn/no-arbitrary-value` | A value in brackets | `p-[12px]` becomes `p-uifn-3` |
| `uifn/no-raw-color` | A colour literal, a Tailwind palette colour, `white` or `black` | `bg-red-500` becomes `bg-uifn-danger-solid` |
| `uifn/require-static-classes` | A class that code puts together, which Tailwind cannot find | `bg-${color}` |
| `uifn/token-misuse` | A token on the wrong utility, a `--uifn-*` variable that does not exist or has a utility of its own, a cryptic token name, or a decorative colour used for text | `bg-uifn-text-primary` becomes `bg-uifn-surface-canvas` |

A finding has `suggestion: { replacement, exact }`. `exact` is `true` only when the replacement has the same value, so review every other replacement before you use it. A replacement keeps the variants, `!` and modifier of the class. There is no suggestion when no token covers the utility, as in `top-[3px]`, or when a class such as `${name}` gives no hint of the utility.

Colours are replaced by role, not by how they look. Sizes in `px` and `rem` are replaced by the nearest token, with 16 pixels to a rem. A value that cannot be compared, such as `50%`, gets an example from the same scale. UIfn has no letter-spacing tokens, so `tracking-[…]` gets the nearest Tailwind name.

`require-static-classes` applies the same check as `assertSafeTailwindClassFragments()` in `@uifn/theme-tailwind`. That check refuses every `+`, also in a complete class such as `[&+p]:mt-2`.

## Options

| Option | Default | Meaning |
| --- | --- | --- |
| `manifest` | required | The utilities that classes may use |
| `classes` | required | Finds the class strings of a file |
| `allowArbitrary` | `LAYOUT_UTILITIES`: `grid-cols`, `grid-rows`, `aspect`, `z`, `translate-*`, `content` | Utilities that may have a value in brackets. Your list replaces the default. Write an arbitrary property as `[mask-type]` |
| `knownVariables` | `[]` | More `--uifn-*` variables that exist, such as those your components set |

The Tailwind preset registers the colour utilities only. The Tailwind 4 CSS from `themeToTailwind4Css()` also registers sizes, spacing, radii and shadows. Register a utility in your theme before you use a replacement that needs it.
