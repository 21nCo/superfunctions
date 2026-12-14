<script lang="ts">
  import { SettingsLayout, type SettingsSection } from '../../src/index.js';

  let {
    current = $bindable(),
    withLinks = false,
    without,
    revised = false,
    oncurrent,
  }: { current?: string; withLinks?: boolean; without?: string; revised?: boolean; oncurrent?: (id: string | undefined) => void } = $props();

  $effect(() => oncurrent?.(current));
</script>

{#snippet profile()}<p>Profile fields</p>{/snippet}
{#snippet appearance()}<p>Appearance fields</p><button type="button">Edit theme</button>{/snippet}
{#snippet revisedAppearance()}<p>Revised appearance fields</p>{/snippet}
{#snippet notifications()}<p>Notification fields</p>{/snippet}
{#snippet bell()}<svg width="16" height="16"></svg>{/snippet}

<SettingsLayout
  bind:current
  sections={[
    { id: 'profile', label: 'Profile', description: 'Your name and photo.', content: profile, ...(withLinks ? { href: '#profile' } : {}) },
    { id: 'appearance', label: 'Appearance', content: revised ? revisedAppearance : appearance, ...(withLinks ? { href: '#appearance' } : {}) },
    { id: 'notifications', label: 'Notifications', icon: bell, content: notifications, ...(withLinks ? { href: '#notifications' } : {}) },
  ].filter((section) => section.id !== without) satisfies SettingsSection[]}
/>
