<script lang="ts">
  import SidebarItem from '../../src/SidebarItem.svelte';
  import SidebarSection from '../../src/SidebarSection.svelte';
</script>

<nav aria-label="Primary">
  <SidebarSection label="Workspace">
    <SidebarItem label="Inbox" href="#inbox" current badge={3} badgeLabel="3 unread">
      {#snippet icon()}<svg viewBox="0 0 16 16"><path d="M2 8h12" /></svg>{/snippet}
    </SidebarItem>
    <SidebarItem label="Refresh" />
    <li>
      <SidebarSection label="Projects">
        <SidebarItem label="Overview" href="#projects" />
      </SidebarSection>
    </li>
  </SidebarSection>
</nav>
