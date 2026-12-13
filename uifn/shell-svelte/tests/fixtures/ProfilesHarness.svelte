<script lang="ts">
  import type { AppearanceProfile, AppearanceProfileRegistry, AppearanceProfileStore, AppearanceValue, SavedAppearance } from '@uifn/theme';
  import { AppearanceProfiles, type AppearanceProfilesLabelOverrides, type AppearanceSchemeFamily, type AppearanceSettingsStore } from '../../src/index.js';

  let {
    appearance = $bindable(),
    store,
    registry,
    labels,
    appearanceStore,
    families,
    inContainer = false,
    onapply,
    onchange,
  }: {
    appearanceStore?: AppearanceSettingsStore;
    families?: readonly AppearanceSchemeFamily[];
    inContainer?: boolean;
    appearance?: SavedAppearance;
    store: AppearanceProfileStore;
    registry?: AppearanceProfileRegistry;
    labels?: AppearanceProfilesLabelOverrides;
    onapply?: (profile: AppearanceProfile, appearance: AppearanceValue) => void;
    onchange?: (profiles: readonly AppearanceProfile[]) => void;
  } = $props();

  let themed: HTMLElement | undefined = $state();
</script>

<button type="button">Before</button>
<div data-testid="themed" bind:this={themed}></div>
<AppearanceProfiles bind:appearance {store} {registry} {labels} {appearanceStore} {families} container={inContainer ? themed : undefined} {onapply} {onchange} />
<pre data-testid="appearance">{JSON.stringify(appearance ?? null)}</pre>
