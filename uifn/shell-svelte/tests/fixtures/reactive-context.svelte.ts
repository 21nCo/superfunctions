/** A `$state` context whose fields tests change in place. */
export function createReactiveContext(): { user: string; section: string } {
  const context = $state({ user: 'test-user', section: 'inbox' });
  return context;
}
