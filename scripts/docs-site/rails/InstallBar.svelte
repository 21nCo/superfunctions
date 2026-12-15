<script lang="ts">
  const { command }: { command: string } = $props();
  let status = $state("");
  let timer: ReturnType<typeof setTimeout> | undefined;

  async function copy() {
    clearTimeout(timer);
    try {
      await navigator.clipboard.writeText(command);
      status = "Command copied.";
      timer = setTimeout(() => (status = ""), 2000);
    } catch {
      status = "Copy failed. Select the command and copy it.";
    }
  }

  $effect(() => () => clearTimeout(timer));
</script>

<div class="rails-install">
  <code>{command}</code>
  <button type="button" aria-label="Copy setup command" onclick={copy}>Copy</button>
</div>
<p class="rails-copy-status" role="status" aria-live="polite">{status}</p>
