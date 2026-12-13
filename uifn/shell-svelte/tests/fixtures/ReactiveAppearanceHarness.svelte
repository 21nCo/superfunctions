<script lang="ts">
  import { FIRST_PARTY_THEMES, definePolicy, type AppearanceProfileRegistry, type SavedAppearance } from '@uifn/theme';
  import { AppearanceSettings } from '../../src/index.js';

  // A $state registry with a custom theme and a $state appearance edited in place.
  const registry = $state<AppearanceProfileRegistry>({ themes: { paper: { theme: { ...FIRST_PARTY_THEMES['uifn-light'], name: 'paper' } } } });
  const policy = definePolicy({}, $state.snapshot(registry) as AppearanceProfileRegistry);
  let appearance = $state<SavedAppearance>({ scheme: { mode: 'light' } });
</script>

<button type="button" onclick={() => { appearance.scheme!.mode = 'dark'; }}>Make dark</button>
<button type="button" onclick={() => { appearance.density = 'compact'; }}>Make compact</button>
<output data-testid="saved">{JSON.stringify(appearance)}</output>
<AppearanceSettings bind:appearance {policy} {registry} />
