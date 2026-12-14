<script lang="ts">
  import { SettingsLayout, type SettingsSection } from '../../src/index.js';

  let { extra = false }: { extra?: boolean } = $props();
  let outer = $state<string | undefined>('account');
</script>

{#snippet email()}<p>Email fields</p>{/snippet}
{#snippet password()}<p>Password fields</p>{/snippet}
{#snippet account()}
  <SettingsLayout
    label="Account settings"
    backLabel="All account settings"
    sections={[
      { id: 'email', label: 'Email', content: email },
      { id: 'password', label: 'Password', content: password },
    ]}
  />
{/snippet}
{#snippet billing()}<p>Billing fields</p>{/snippet}

<SettingsLayout
  bind:current={outer}
  sections={[
    { id: 'account', label: 'Account', content: account },
    ...(extra ? [{ id: 'billing', label: 'Billing', content: billing }] : []),
  ] satisfies SettingsSection[]}
/>
