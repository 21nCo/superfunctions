/** A `$state` context whose fields tests change in place. */
export function createReactiveContext(): { user: string; section: string } {
  const context = $state({ user: 'test-user', section: 'inbox' });
  return context;
}

/** A `$state` counter a search source writes, as request bookkeeping would. */
export function createReactiveCounter(): { count: number } {
  const counter = $state({ count: 0 });
  return counter;
}
