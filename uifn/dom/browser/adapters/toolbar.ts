// The Toolbar keyboard fixture shared by every framework's scenario.
export interface ToolbarFixtureOptions {
  /** Configure items up front, including one that never mounts, instead of inferring them from mounted controls. */
  explicit?: boolean;
  /** Render the disabled button as a link with its own activation handlers (React only). */
  polymorphic?: boolean;
}

/** Scenario names each framework's mount module registers, with the options they mount. */
export const TOOLBAR_SCENARIOS: Record<string, ToolbarFixtureOptions> = {
  toolbar: {},
  'toolbar-explicit': { explicit: true },
  'toolbar-polymorphic': { polymorphic: true },
};

export const TOOLBAR_CONTROLS: readonly { label: string; value: string; disabled?: boolean }[] = [
  { label: 'Hidden', value: 'hidden' },
  { label: 'First', value: 'A B' },
  { label: 'Unavailable', value: 'unavailable', disabled: true },
  { label: 'Last', value: 'a-b' },
];

export function toolbarItems({ explicit }: ToolbarFixtureOptions): { id: string }[] | undefined {
  return explicit ? [{ id: 'unmounted' }, ...TOOLBAR_CONTROLS.map(({ value }) => ({ id: value }))] : undefined;
}

// CSS alone hides the first control and, below 700px, keeps it hidden by visibility; an ancestor's data-state hides
// the whole toolbar by visibility, which changes no box size.
const TOOLBAR_CSS = `
  [data-value="hidden"] { display: none; }
  @media (max-width: 700px) { [data-value="hidden"] { visibility: hidden; } }
  #toolbar-panel[data-state="closed"] { visibility: hidden; }
`;

/** Adds the fixture's style sheet once per page. */
export function installToolbarStyles(): void {
  if (document.getElementById('toolbar-fixture-styles')) return;
  const style = document.createElement('style');
  style.id = 'toolbar-fixture-styles';
  style.textContent = TOOLBAR_CSS;
  document.head.append(style);
}
