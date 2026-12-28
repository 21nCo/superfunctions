<script lang="ts">
  import { page } from "$app/stores";
</script>

<svelte:head>
  <title>{$page.status} — Superfunctions docs</title>
</svelte:head>

<main class="docsfn-layout" id="main_content" tabindex="-1">
  <h1>{$page.status}</h1>
  <p>{$page.error?.message ?? "Unable to load this page."}</p>
</main>
