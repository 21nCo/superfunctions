<script lang="ts">
  import type { ComponentProps } from 'svelte';
  import ToastListHarness from './ToastListHarness.svelte';

  /** A list the test changes in place, as an app does with `$state`. */
  export const list: NonNullable<ComponentProps<typeof ToastListHarness>['toasts']> = $state([]);
</script>

<ToastListHarness toasts={list} />
