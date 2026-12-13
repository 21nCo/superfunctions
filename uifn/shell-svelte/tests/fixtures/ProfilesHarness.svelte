<script lang="ts">
  import type { AppearanceProfile, AppearanceProfileRegistry, AppearanceProfileStore, AppearanceValue, SavedAppearance } from '@uifn/theme';
  import { AppearanceProfiles, type AppearanceProfilesLabelOverrides } from '../../src/index.js';

  let {
    appearance = $bindable(),
    store,
    registry,
    labels,
    onapply,
    onchange,
  }: {
    appearance?: SavedAppearance;
    store: AppearanceProfileStore;
    registry?: AppearanceProfileRegistry;
    labels?: AppearanceProfilesLabelOverrides;
    onapply?: (profile: AppearanceProfile, appearance: AppearanceValue) => void;
    onchange?: (profiles: readonly AppearanceProfile[]) => void;
  } = $props();
</script>

<button type="button">Before</button>
<AppearanceProfiles bind:appearance {store} {registry} {labels} {onapply} {onchange} />
<pre data-testid="appearance">{JSON.stringify(appearance ?? null)}</pre>
