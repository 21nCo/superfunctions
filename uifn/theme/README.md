# @uifn/theme

Runtime CSS variable mounting, theme providers, scoped themes, and media preference sync for `uifn`.

`@uifn/theme` consumes semantic token contracts from `@uifn/tokens` and keeps CSS variables as the runtime source of truth.

Themes can be mounted globally, into scoped roots, or into shadow roots through adopted stylesheets. Runtime switching only changes CSS variables; it does not require rebuilding Tailwind output.

Status: `ga-candidate`.

## Appearance policies

A product decides which appearance settings its users may change. Each axis (`scheme.mode`, `scheme.light`, `scheme.dark`, `shape`, `typeface`, `size`, `density`, `direction`, `contrast`) is either fixed to one value or editable within a list of options. An axis the policy leaves out is editable with every registered option. With no typefaces registered, `typeface` is fixed to the product's own font and hidden; `{ mode: 'fixed', value: undefined }` does the same when typefaces are registered.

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

`resolveAppearance` accepts any value read back from storage (`unknown`) and treats it as untrusted. A fixed axis always takes the policy's value; an editable axis takes the saved value when it is one of the options, otherwise the policy default, then the system value when it is an option (an unset system typeface, meaning the product's own font, always counts), then the first option. Each saved value that was overridden or not allowed is listed in `fallbacks` with its `reason` (`fixed` or `not-allowed`). The saved appearance is never rewritten, so a later, looser policy restores the user's choice.

Only a policy returned by `definePolicy` is accepted (a copy is refused, so its rules cannot be edited past validation); a policy made through the ESM build is accepted by the CommonJS build and the reverse. That handoff needs a writable `globalThis`; where it is frozen or non-extensible before `@uifn/theme` loads, create and use each policy through the same build. `resolveAppearance` reads only plain own properties of the saved value, so getters never run.
