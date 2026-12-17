<script lang="ts">
  import { onMount } from "svelte";

  type ThemeMode = "light" | "dark" | "system";
  // Shared with the product sites, so the choice carries across a product's origin.
  const storageKey = "superfunctions-landing-theme";

  let mode: ThemeMode = $state("system");
  let mediaQuery: MediaQueryList | null = null;

  function applyTheme(nextMode: ThemeMode) {
    mode = nextMode;
    const dark = nextMode === "dark" || (nextMode === "system" && Boolean(mediaQuery?.matches));
    document.documentElement.dataset.theme = dark ? "dark" : "light";
    document.documentElement.dataset.themeMode = nextMode;
    try {
      localStorage.setItem(storageKey, nextMode);
    } catch {
      /* The theme still works when storage is unavailable. */
    }
  }

  onMount(() => {
    mediaQuery = window.matchMedia("(prefers-color-scheme: dark)");
    let stored: string | null = null;
    try {
      stored = localStorage.getItem(storageKey);
    } catch {
      /* Use the system preference. */
    }
    applyTheme(stored === "light" || stored === "dark" ? stored : "system");
    const onChange = () => {
      if (mode === "system") applyTheme("system");
    };
    mediaQuery.addEventListener("change", onChange);
    return () => mediaQuery?.removeEventListener("change", onChange);
  });
</script>

<div class="rails-theme" role="group" aria-label="Theme">
  <button type="button" aria-label="Use light theme" aria-pressed={mode === "light"} onclick={() => applyTheme("light")}>
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="4" /><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41" /></svg>
  </button>
  <button type="button" aria-label="Use dark theme" aria-pressed={mode === "dark"} onclick={() => applyTheme("dark")}>
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z" /></svg>
  </button>
  <button type="button" aria-label="Use system theme" aria-pressed={mode === "system"} onclick={() => applyTheme("system")}>
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect width="20" height="14" x="2" y="3" rx="2" /><path d="M8 21h8M12 17v4" /></svg>
  </button>
</div>
