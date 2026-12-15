<script lang="ts">
  import { Button } from '@uifn/components-svelte/button';
  import { styledDefaults } from './styled-defaults.js';

  // A visible, labelled way to close a narrow-screen overlay. The scrim is hidden from assistive technology and the
  // toggles are inert while an overlay is open, so touch screen reader and switch users need this control.
  let { label, onclose }: { label: string; onclose: () => void } = $props();
</script>

<div data-uifn-shell-part="overlay-header">
  <Button {...styledDefaults} type="button" variant="ghost" aria-label={label} data-uifn-shell-part="overlay-close" onclick={onclose}>
    <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round">
      <path d="M6 6l12 12M18 6L6 18" />
    </svg>
  </Button>
</div>
