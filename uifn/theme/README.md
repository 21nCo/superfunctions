# @uifn/theme

Runtime CSS variable mounting, theme providers, scoped themes, and media preference sync for `uifn`.

`@uifn/theme` consumes semantic token contracts from `@uifn/tokens` and keeps CSS variables as the runtime source of truth.

Themes can be mounted globally, into scoped roots, or into shadow roots through adopted stylesheets. Runtime switching only changes CSS variables; it does not require rebuilding Tailwind output.

Use `createBrandTheme` with `scrim`, `focusRing`, and `info` to override the modal backdrop, keyboard focus indicator, and informational tone. The default scrim matches the components' built-in backdrop, and the default info tone uses the brand accent.

The first-party themes and the default brand generator set `color.focus.ring` to CSS `initial`, so component variants keep their own focus accent. Set the token to a CSS color to use a single focus ring color across variants.

First-party and brand themes supply body-copy-safe `text.subtle` and decorative `emphasis` and `border` steps for every tone. The decorative colors blend toward each tone's solid fill from its subtle background. Custom decorative steps use the accent by default. Authors can opt a tone border into the 3:1 control-edge check against `surface.raised` with `$extensions.uifn.contrastAgainst`.

Custom themes can set dimension tokens under `control.coarseSize.sm`, `control.coarseSize.md`, or `control.coarseSize.lg`. For example, set `control.coarseSize.md` to `2.75rem` so components using the medium control size get a larger hit area when the primary pointer is coarse. `themeToCSS` emits the overrides under the theme's selector in a `(pointer: coarse)` media query. `mountTheme` and `applyAppearance` apply the same overrides at runtime. Use the returned cleanup before replacing an inline mount. Sizes without a coarse override use their ordinary control size.

## Build a theme from a brand palette

`createThemeFromPalette` returns light and dark themes from explicit brand colors. Each palette requires `canvas`, `text`, and `accent`. The other roles are optional. Supplied colors keep their original CSS spelling. Use opaque hex, OKLCH, `color(srgb …)` or `color(srgb-linear …)` values. Scrim and focus can use browser CSS color expressions.

```ts
import { createThemeFromPalette } from '@uifn/theme/palette';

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

The generator fills missing surface depths, tone fills, labels, and disabled text. A derived depth falls back to the canvas if its tint would drop primary text below 4.5:1 in web or Swift output. Secondary text uses primary text when the muted color fails against a raised, sunken, overlay, or depth surface. Accent text pairs with the soft accent. The solid and hover fills get their own readable labels in `accent.contrast` and `accent.hover-contrast`. Optional subtle text supports body copy and must meet 4.5:1 against the canvas. The palette checks both clipped and gamut-mapped colors in sRGB and Display P3. Invalid contrast throws `UIFN_TOKEN_CONTRAST_FAILED` with the two token paths and the appearance.

Shared `foundations.radius` accepts a CSS radius value for `radius.md` or a map of named radius values. `foundations.fontFamily` accepts a CSS sans-family list or a map with `sans` and `mono` entries. CSS variables in scrim, focus, and foundations resolve where the theme is mounted. When a variable supplies part of a value, give it a CSS fallback that fits that part of the expression.

Status: `ga-candidate`.

## Appearance policies

A product decides which appearance settings its users may change. Each axis (`scheme.mode`, `scheme.light`, `scheme.dark`, `shape`, `typeface`, `size`, `density`, `direction`, `contrast`) is either fixed to one value or editable within a list of options. An axis the policy leaves out is editable with every registered option. With no typefaces registered, `typeface` is fixed to `undefined` (no typeface) and hidden; `{ mode: 'fixed', value: undefined }` does the same when typefaces are registered. An `undefined` typeface means `createAppearance`'s default typeface: `defaults.typeface` when you pass one, otherwise the product's own font. To keep the product font under such a policy, leave `defaults.typeface` out of the options you pass with the resolved value.

```ts
import { createAppearance, definePolicy, editableAxes, resolveAppearance } from '@uifn/theme';

const registry = { themes: productThemes, typefaces: productTypefaces };
const policy = definePolicy({
  shape: { mode: 'fixed', value: 'soft' },
  density: { mode: 'editable', options: ['compact', 'comfortable'], default: 'comfortable' },
}, registry);

const { value, fallbacks } = resolveAppearance(policy, savedAppearance, createAppearance(registry).value);
const appearance = createAppearance({ ...registry, ...value });
editableAxes(policy); // the settings a settings screen shows
```

`definePolicy` throws `AppearancePolicyError` (`code: 'UIFN_APPEARANCE_POLICY_INVALID'`, with the `axis`) for an unknown axis, a value or option that is not registered, a repeated option, an empty option list, or a default outside the options.

`resolveAppearance` accepts any value read back from storage (`unknown`) and treats it as untrusted. A fixed axis always takes the policy's value; an editable axis takes the saved value when it is one of the options, otherwise the policy default, then the system value when it is an option (an unset system typeface always counts), then the first option. Each saved value that was overridden or not allowed is listed in `fallbacks` with its `reason` (`fixed` or `not-allowed`). The saved appearance is never rewritten, so a later, looser policy restores the user's choice.

A policy fixes the requested settings, not what a palette can render. For example, `contrast` fixed to `more` requests the high-contrast variant; with a standard theme that has no `highContrast` pair, `createAppearance` renders that standard palette and reports a `contrast` fallback in `getSnapshot().fallbacks` (a theme that is itself high contrast reports `more` with no fallback). Register a high-contrast pair for every reachable standard theme when the rendered contrast must follow the policy.

Only a policy returned by `definePolicy` is accepted (a copy is refused, so its rules cannot be edited past validation); a policy made through the ESM build is accepted by the CommonJS build and the reverse. That handoff needs a writable `globalThis`; where it is frozen or non-extensible before `@uifn/theme` loads, create and use each policy through the same build. `resolveAppearance` reads only plain own properties of the saved value, so getters never run.

## Saved appearance profiles

Use `createProfileStore()` for an in-memory session or pass `createLocalStorageProfileStorage()` to persist profiles between visits. Pass the same theme, shape, typeface and default options you give `createAppearance` so custom choices can be restored.

```ts
import { createAppearance, createLocalStorageProfileStorage, createProfileStore } from '@uifn/theme';

const profiles = createProfileStore(createLocalStorageProfileStorage());
const current = createAppearance({ scheme: { mode: 'dark' } });
const evening = profiles.save('Evening', current.value);
profiles.select(evening.id);
const active = profiles.active;
```

`save` trims names and accepts 1–60 characters. Names are unique regardless of case. `select` makes a saved profile active, `select(null)` clears the selection, and `remove` clears it when the active profile is deleted. IDs use the platform's `crypto.randomUUID()` when available or secure random bytes. Pass `createId` to provide your own IDs. Pass `storageKey` to keep different products' profiles separate. The default key is `APPEARANCE_PROFILE_STORAGE_KEY` (`uifn.appearance.profiles`). Its JSON contains `schemaVersion`, `activeId` and `profiles`.

After a change, `lastPersistenceSucceeded === false` means the change is available in memory for this session. `true` means the configured adapter accepted the latest snapshot. The lifetime of that snapshot depends on the adapter. The value starts as `undefined`, and actions that make no change leave it as it was. Storage adapters can report a failed write or removal by returning `false` or throwing.

Before writing, the store compares the current storage bytes with the snapshot it last loaded or saved. If another tab wrote a different snapshot, the store keeps the local change in memory and reports `lastPersistenceSucceeded === false`. Create a new store to load the latest saved profiles. The comparison and the write use separate synchronous calls to the storage adapter.

`serializeAppearance` writes one appearance as `{ schemaVersion: 1, appearance }`. `parseAppearance` restores known choices, falls back to defaults for invalid or removed choices, and reports repairs with their field paths. Extra fields from newer versions are ignored and reported. The store exposes repairs from loading and preserves the stored appearance when you rename or select a profile. The store loads readable profiles from newer versions and keeps their stored JSON intact. Changes to a newer collection or made after a failed initial read last for the current session. A custom storage adapter returns `null` for a missing key and `undefined` when a read fails. Apply your product policy with `resolveAppearance` before using a profile's appearance.

## Apply appearance before first paint

Use `applyAppearance(root, controller.getSnapshot())` to set the resolved theme variables and appearance attributes on an element. The returned function restores the previous attributes and inline values. `preferenceAttributes(snapshot, mode => productThemeName(mode))` also accepts a theme-name resolver for callers that use the theme preference controller.

For server rendering, place the script returned by `appearanceBootScript()` in a synchronous inline `<script>` in `<head>`. Pass the same `policy`, theme, shape, and typeface registrations, defaults, and `storageKey` as your app. The script reads the active profile in the current storage format and selects only values allowed by the product policy. Malformed or newer collections keep the rendered defaults until the profile store loads on the client.

Load the stylesheet for those choices in `<head>` as well. The boot script selects through `data-uifn-theme`, `data-uifn-shape`, `data-uifn-density`, `data-uifn-typeface`, `data-uifn-size`, and `dir`. Use those selectors for any first-paint styles your app supplies. At runtime, `applyAppearance` also sets inline theme, shape, font, and size variables.

```ts
import { appearanceBootScript, appearanceBootScriptHash } from '@uifn/theme';

const script = appearanceBootScript({ policy, themes, storageKey: 'example.appearance' });
const cspSource = appearanceBootScriptHash(script);
```

Add `cspSource` to your Content Security Policy's `script-src`. Emit the script exactly as returned, including its spacing. The generated script is under 1,500 UTF-8 bytes. If your configuration exceeds that size, the helper throws a `RangeError`. Limit the allowed choices to those your product offers.
