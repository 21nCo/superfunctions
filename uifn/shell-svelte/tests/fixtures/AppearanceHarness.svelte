<script lang="ts">
  import type { AppearancePolicy, AppearanceProfileRegistry, AppearanceValue, SavedAppearance } from '@uifn/theme';
  import { AppearanceSettings, type AppearanceSchemeFamily, type AppearanceSettingsLabels, type AppearanceSettingsStore } from '../../src/index.js';

  let {
    appearance = $bindable(),
    policy,
    registry,
    store,
    families,
    dir,
    labels,
    onchange,
  }: {
    appearance?: SavedAppearance;
    policy: AppearancePolicy;
    registry?: AppearanceProfileRegistry;
    store?: AppearanceSettingsStore;
    families?: readonly AppearanceSchemeFamily[];
    dir?: 'ltr' | 'rtl';
    labels?: Partial<AppearanceSettingsLabels>;
    onchange?: (appearance: SavedAppearance, effective: AppearanceValue) => void;
  } = $props();
</script>

<div {dir}>
  <AppearanceSettings bind:appearance {policy} {registry} {store} {families} {labels} {onchange} />
</div>
