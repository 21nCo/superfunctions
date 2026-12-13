<script lang="ts">
  import type { AppearancePolicy, AppearanceProfileRegistry, AppearanceValue, SavedAppearance } from '@uifn/theme';
  import { AppearanceSettings, type AppearanceSchemeFamily, type AppearanceSettingsStore } from '../../src/index.js';

  let {
    appearance = $bindable(),
    policy,
    registry,
    store,
    families,
    dir,
    onchange,
  }: {
    appearance?: SavedAppearance;
    policy: AppearancePolicy;
    registry?: AppearanceProfileRegistry;
    store?: AppearanceSettingsStore;
    families?: readonly AppearanceSchemeFamily[];
    dir?: 'ltr' | 'rtl';
    onchange?: (appearance: SavedAppearance, effective: AppearanceValue) => void;
  } = $props();
</script>

<div {dir}>
  <AppearanceSettings bind:appearance {policy} {registry} {store} {families} {onchange} />
</div>
