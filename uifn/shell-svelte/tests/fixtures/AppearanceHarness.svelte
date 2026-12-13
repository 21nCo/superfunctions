<script lang="ts">
  import type { AppearancePolicy, AppearanceProfileRegistry, AppearanceValue, SavedAppearance } from '@uifn/theme';
  import { AppearanceSettings, type AppearanceSchemeFamily, type AppearanceSettingsLabelOverrides, type AppearanceSettingsStore } from '../../src/index.js';

  let {
    appearance = $bindable(),
    policy,
    registry,
    store,
    families,
    dir,
    labels,
    inForm = false,
    onchange,
  }: {
    appearance?: SavedAppearance;
    policy: AppearancePolicy;
    registry?: AppearanceProfileRegistry;
    store?: AppearanceSettingsStore;
    families?: readonly AppearanceSchemeFamily[];
    dir?: 'ltr' | 'rtl';
    labels?: AppearanceSettingsLabelOverrides;
    inForm?: boolean;
    onchange?: (appearance: SavedAppearance, effective: AppearanceValue) => void;
  } = $props();
</script>

{#snippet settings()}
  <AppearanceSettings bind:appearance {policy} {registry} {store} {families} {labels} {onchange} />
{/snippet}

<div {dir}>
  {#if inForm}
    <form aria-label="Preferences">{@render settings()}<button type="reset">Reset form</button></form>
  {:else}
    {@render settings()}
  {/if}
</div>
