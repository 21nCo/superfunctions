/** A `$state` counter a search source writes, as request bookkeeping would. */
export function createReactiveCounter(): { count: number } {
  const counter = $state({ count: 0 });
  return counter;
}
