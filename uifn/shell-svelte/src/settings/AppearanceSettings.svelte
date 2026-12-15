<script lang="ts" module>
  import type { AppearancePolicy, AppearanceProfileRegistry, AppearanceValue, SavedAppearance } from '@uifn/theme';
  import type { AppearanceSchemeFamily, AppearanceSettingsLabelOverrides } from './appearance.js';

  /** Where AppearanceSettings saves each change. */
  export interface AppearanceSettingsStore {
    /**
     * Returns `false` when the appearance could not be saved, or a promise that rejects or resolves to `false`; any other
     * result counts as saved. Failures are reported through `onerror`.
     */
    save(appearance: SavedAppearance): unknown;
  }

  export interface AppearanceSettingsProps {
    /**
     * The user's saved choices. Bindable: every change and the reset write a new object here at once, so an app
     * that applies the effective appearance from it previews each choice live.
     */
    appearance?: SavedAppearance;
    /** From definePolicy: fixed axes are hidden; editable axes offer only their options. */
    policy: AppearancePolicy;
    /** The themes, shapes, typefaces and defaults passed to definePolicy and createAppearance. */
    registry?: AppearanceProfileRegistry;
    /** Saves each change and the reset. */
    store?: AppearanceSettingsStore;
    /** Called after each change and the reset with the saved choices and the effective appearance. */
    onchange?: (appearance: SavedAppearance, effective: AppearanceValue) => void;
    /**
     * Called when the store fails to save a change: `save` throws, returns `false`, or returns a promise that rejects or
     * resolves to `false` (reported as an Error). The change stays applied. Without it the error is logged to the console.
     */
    onerror?: (error: unknown, appearance: SavedAppearance) => void;
    /** Pairs light and dark themes; by default themes are grouped by their id without `-light` or `-dark`. */
    families?: readonly AppearanceSchemeFamily[];
    /** Visible strings; label maps such as `modes` or `families` extend the defaults. */
    labels?: AppearanceSettingsLabelOverrides;
    class?: string;
  }
</script>

<script lang="ts">
  import { Button } from '@uifn/components-svelte/button';
  import { styledDefaults } from '../styled-defaults.js';
  import type { AppearanceAxis, AppearanceSize, AppearanceTypeface, ThemeDensity, ThemePreference } from '@uifn/theme';
  import ChoiceGroup, { type ChoiceOption } from './ChoiceGroup.svelte';
  import {
    editableOptions,
    effectiveAppearance,
    humanize,
    registryDefaults,
    schemeChoices,
    mergeLabels,
    selectedFamily,
    themeLabel,
    themeSide,
    shapePreviews,
    themePreviews,
    withChoices,
    withoutEditableChoices,
  } from './appearance.js';

  let {
    appearance = $bindable(),
    policy,
    registry: registryInput = {},
    store,
    onchange,
    onerror,
    families,
    labels: labelOverrides,
    class: className,
  }: AppearanceSettingsProps = $props();

  const labels = $derived(mergeLabels(labelOverrides));
  // Plain copies: a $state registry would reach structuredClone as a proxy, and reading the saved choices through
  // ordinary property access tracks in-place edits of nested fields such as appearance.scheme.mode.
  const registry = $derived($state.snapshot(registryInput) as AppearanceProfileRegistry);
  const saved = $derived(withChoices(appearance, {}));
  const defaults = $derived(registryDefaults(registry));
  const effective = $derived(effectiveAppearance(policy, saved, defaults));

  const modes = $derived(editableOptions<ThemePreference>(policy, 'scheme.mode'));
  const scheme = $derived(schemeChoices(policy, registry, families, labels.families));
  const shapes = $derived(editableOptions<string>(policy, 'shape'));
  const typefaces = $derived(editableOptions<string>(policy, 'typeface'));
  const sizes = $derived(editableOptions<AppearanceSize>(policy, 'size'));
  const densities = $derived(editableOptions<ThemeDensity>(policy, 'density'));
  const hasChoices = $derived(Boolean(modes || scheme.light || scheme.dark || shapes || typefaces || sizes || densities));

  const themeIds = $derived([
    ...scheme.families.flatMap((family) => [family.light, family.dark].filter((id): id is string => id !== undefined)),
    ...(scheme.paired ? [] : [...(scheme.light ?? []), ...(scheme.dark ?? [])]),
  ]);
  const previews = $derived(themePreviews(registry, themeIds));
  const shapeStyles = $derived(shapePreviews(registry, shapes ?? []));
  const faces = $derived(new Map((registry.typefaces ?? []).map((face: AppearanceTypeface) => [face.id, face])));
  const family = $derived(selectedFamily(scheme, effective));

  function commit(next: SavedAppearance): void {
    appearance = next;
    // The change applies before it is saved, so a store that fails cannot hold back the preview.
    onchange?.(next, effectiveAppearance(policy, next, defaults));
    if (!store) return;
    let result: unknown;
    try {
      result = store.save(next);
    } catch (error) {
      failed(error, next);
      return;
    }
    // Outside the try, so an onerror that throws is not reported again. A fresh promise reads a thenable's `then` once,
    // and turns a getter that throws (even on a native promise, which Promise.resolve would hand back) into a rejection.
    if (result === false) failed(notSaved(), next);
    else void new Promise((resolve) => resolve(result)).then((saved) => { if (saved === false) failed(notSaved(), next); }, (error: unknown) => failed(error, next));
  }

  function notSaved(): Error {
    return new Error('The store could not save the appearance.');
  }

  function failed(error: unknown, next: SavedAppearance): void {
    if (onerror) onerror(error, next);
    else console.error('AppearanceSettings: the store could not save the appearance.', error);
  }

  function choose(choices: Partial<Record<AppearanceAxis, unknown>>): void {
    commit(withChoices(saved, choices));
  }

  function reset(): void {
    commit(withoutEditableChoices(saved, policy));
  }

  function pickFamily(id: string): void {
    const picked = scheme.families.find((item) => item.id === id);
    if (!picked) return;
    choose({
      ...(scheme.light ? { 'scheme.light': picked.light } : {}),
      ...(scheme.dark ? { 'scheme.dark': picked.dark } : {}),
    });
  }

  // A picker's themes, named by family; themes that would share a name add their mode, such as "Standard (Dark)".
  function themeOptions(ids: readonly string[]): ChoiceOption<string>[] {
    const named = ids.map((id) => ({ value: id, label: themeLabel(scheme, id) }));
    return named.map((item) => named.filter((other) => other.label === item.label).length > 1
      ? { ...item, label: `${item.label} (${labels.modes[themeSide(registry, item.value)]})` }
      : item);
  }

  const options = <T extends string | number>(values: readonly T[] | undefined, label: (value: T) => string): ChoiceOption<T>[] =>
    (values ?? []).map((value) => ({ value, label: label(value) }));
</script>

{#snippet swatch(id: string | undefined)}
  {#if id !== undefined}
    <span data-uifn-settings-part="swatch" data-theme-id={id} aria-hidden="true">
      {#each previews.get(id)?.swatches ?? [] as color, index (index)}
        <span style:background-color={color}></span>
      {/each}
    </span>
  {/if}
{/snippet}

{#snippet themeOption(item: ChoiceOption<string>)}
  {@render swatch(item.value)}
  <span data-uifn-settings-part="choice-label">{item.label}</span>
{/snippet}

<div data-uifn-settings-part="appearance" class={className}>
  {#if !hasChoices}
    <p data-uifn-settings-part="empty">{labels.empty}</p>
  {:else}
    {#if modes}
      <ChoiceGroup part="mode" legend={labels.mode} options={options(modes, (mode) => labels.modes[mode] ?? humanize(mode))} value={effective.scheme.mode} onchange={(mode) => choose({ 'scheme.mode': mode })} />
    {/if}

    {#if scheme.paired}
      <ChoiceGroup part="scheme" variant="cards" legend={labels.scheme} options={scheme.families.map((item) => ({ value: item.id, label: item.label }))} value={family?.id} onchange={pickFamily}>
        {#snippet option(item)}
          {@const owner = scheme.families.find((entry) => entry.id === item.value)}
          <span data-uifn-settings-part="swatches">
            {#if scheme.light}{@render swatch(owner?.light)}{/if}
            {#if scheme.dark}{@render swatch(owner?.dark)}{/if}
          </span>
          <span data-uifn-settings-part="choice-label">{item.label}</span>
        {/snippet}
      </ChoiceGroup>
    {:else}
      {#if scheme.light}
        <ChoiceGroup part="scheme-light" variant="cards" legend={labels.lightScheme} options={themeOptions(scheme.light)} value={effective.scheme.light} onchange={(id) => choose({ 'scheme.light': id })} option={themeOption} />
      {/if}
      {#if scheme.dark}
        <ChoiceGroup part="scheme-dark" variant="cards" legend={labels.darkScheme} options={themeOptions(scheme.dark)} value={effective.scheme.dark} onchange={(id) => choose({ 'scheme.dark': id })} option={themeOption} />
      {/if}
    {/if}

    {#if shapes}
      <ChoiceGroup part="shape" variant="cards" legend={labels.shape} options={options(shapes, (shape) => labels.shapes[shape] ?? humanize(shape))} value={effective.shape} onchange={(shape) => choose({ shape })}>
        {#snippet option(item)}
          <span data-uifn-settings-part="shape-preview" style={shapeStyles.get(item.value)} aria-hidden="true"><span></span></span>
          <span data-uifn-settings-part="choice-label">{item.label}</span>
        {/snippet}
      </ChoiceGroup>
    {/if}

    {#if typefaces}
      <ChoiceGroup part="typeface" variant="cards" legend={labels.typeface} options={options(typefaces, (id) => faces.get(id)?.label ?? humanize(id))} value={effective.typeface} onchange={(typeface) => choose({ typeface })}>
        {#snippet option(item)}
          <span data-uifn-settings-part="typeface-preview" style:font-family={faces.get(item.value)?.family} aria-hidden="true">Aa</span>
          <span data-uifn-settings-part="choice-label">{item.label}</span>
        {/snippet}
      </ChoiceGroup>
    {/if}

    {#if sizes}
      <ChoiceGroup part="size" legend={labels.size} options={options(sizes, labels.sizeValue)} value={effective.size} onchange={(size) => choose({ size })} />
    {/if}

    {#if densities}
      <ChoiceGroup part="density" legend={labels.density} options={options(densities, (density) => labels.densities[density] ?? humanize(density))} value={effective.density} onchange={(density) => choose({ density })} />
    {/if}

    <div data-uifn-settings-part="actions">
      <Button {...styledDefaults} type="button" variant="outline" data-uifn-settings-part="reset" onclick={reset}>{labels.reset}</Button>
    </div>
  {/if}
</div>
