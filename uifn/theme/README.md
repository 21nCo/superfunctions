# @uifn/theme

Runtime CSS variable mounting, theme providers, scoped themes, and media preference sync for `uifn`.

`@uifn/theme` consumes semantic token contracts from `@uifn/tokens` and keeps CSS variables as the runtime source of truth.

Themes can be mounted globally, into scoped roots, or into shadow roots through adopted stylesheets. Runtime switching only changes CSS variables; it does not require rebuilding Tailwind output.

Use `createBrandTheme` with `scrim`, `focusRing`, and `info` to override the modal backdrop, keyboard focus indicator, and informational tone. The default scrim matches the components' built-in backdrop, and the default info tone uses the brand accent.

The first-party themes and the default brand generator set `color.focus.ring` to CSS `initial`, so component variants keep their own focus accent. Set the token to a CSS color to use a single focus ring color across variants.

## Build a theme from a brand palette

`createThemeFromPalette` returns light and dark themes from explicit brand colors. Each palette requires `canvas`, `text`, and `accent`. The other roles are optional. Supplied colors keep their original CSS spelling. Use opaque hex, OKLCH, `color(srgb …)` or `color(srgb-linear …)` values. Scrim and focus can use browser CSS color expressions.

```ts
import { createThemeFromPalette } from '@uifn/theme';

const { light, dark } = createThemeFromPalette({
  name: 'example',
  light: { canvas: '#fff', text: '#181024', accent: '#4328a0', accentSoft: '#eee8ff', accentText: '#36227d' },
  dark: { canvas: '#181024', text: '#f3eff7', accent: '#ad91fa' },
  foundations: { radius: { md: '8px' }, fontFamily: 'Example Sans, sans-serif' },
});
```

| Input roles | Public color roles |
| --- | --- |
| `canvas`, `surface`, `surfaceRaised`, `surfaceMuted` | `surface.canvas`, `surface.depth-1`, `surface.raised`, `surface.sunken` |
| `border`, `borderStrong` | `border.default`, `border.strong` |
| `text`, `textMuted`, `textSubtle` | `text.primary`, `text.muted`, `text.subtle` |
| `accent`, `accentHover`, `accentSoft`, `accentText` | `accent.solid`, `accent.hover`, `accent.subtle`, `accent.text` |
| `danger`, `dangerSoft`, `warning`, `warningSoft`, `success`, `successSoft`, `info`, `infoSoft` | Each tone's `solid` and `subtle` |
| `overlay`, `focus` | `overlay.scrim`, `focus.ring` |

The generator fills missing surface depths, tone fills, labels, and disabled text. Accent text pairs with the soft accent. The solid and hover fills get their own readable labels in `accent.contrast` and `accent.hover-contrast`. Optional subtle text supports body copy and must meet 4.5:1 against the canvas. Invalid contrast throws `UIFN_TOKEN_CONTRAST_FAILED` with the two token paths and the appearance.

Shared `foundations.radius` accepts a CSS radius value for `radius.md` or a map of named radius values. `foundations.fontFamily` accepts a CSS sans-family list or a map with `sans` and `mono` entries. CSS variables in scrim, focus, and foundations resolve where the theme is mounted. When a variable supplies part of a value, give it a CSS fallback that fits that part of the expression.

Status: `ga-candidate`.
