<script lang="ts">
  import type { AppearancePolicy, AppearanceProfile, AppearanceProfileRegistry, AppearanceProfileStore, AppearanceValue, SavedAppearance } from '@uifn/theme';
  import { AppearanceProfiles, type AppearanceProfilesLabelOverrides, type AppearanceSchemeFamily, type AppearanceSettingsLabelOverrides, type AppearanceSettingsStore } from '../../src/index.js';

  let {
    appearance = $bindable(),
    store,
    registry,
    labels,
    appearanceLabels,
    appearanceStore,
    families,
    inContainer = false,
    policy,
    onapply,
    onchange,
  }: {
    appearanceStore?: AppearanceSettingsStore;
    families?: readonly AppearanceSchemeFamily[];
    inContainer?: boolean;
    policy?: AppearancePolicy;
    appearance?: SavedAppearance;
    store: AppearanceProfileStore;
    registry?: AppearanceProfileRegistry;
    labels?: AppearanceProfilesLabelOverrides;
    appearanceLabels?: AppearanceSettingsLabelOverrides;
    onapply?: (profile: AppearanceProfile, appearance: AppearanceValue) => void;
    onchange?: (profiles: readonly AppearanceProfile[]) => void;
  } = $props();

  let themed: HTMLElement | undefined = $state();
</script>

<button type="button">Before</button>
<div data-testid="themed" bind:this={themed}></div>
<AppearanceProfiles bind:appearance {store} {registry} {labels} {appearanceLabels} {appearanceStore} {policy} {families} container={inContainer ? themed : undefined} {onapply} {onchange} />
<pre data-testid="appearance">{JSON.stringify(appearance ?? null)}</pre>
