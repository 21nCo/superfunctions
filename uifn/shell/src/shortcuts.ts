export interface ShortcutRegistration {
  readonly id: string;
  readonly keys: string;
  readonly scope?: string;
  readonly allowInInput?: boolean;
  readonly run: (event: KeyboardEvent) => void;
}

export interface ShortcutOptions {
  readonly platform?: 'apple' | 'other';
  readonly chordTimeoutMs?: number;
}

export interface ShortcutConflict {
  readonly scope: string;
  readonly ids: readonly [string, string];
  readonly kind: 'duplicate' | 'prefix';
}

export interface ShortcutSnapshot {
  readonly scopes: readonly string[];
  readonly conflicts: readonly ShortcutConflict[];
  readonly pending: {
    readonly entered: readonly string[];
    readonly next: readonly string[];
  } | null;
}

export interface ShortcutRegistry {
  register(shortcut: ShortcutRegistration): () => void;
  pushScope(scope: string): () => void;
  describeShortcut(id: string): string | undefined;
  getSnapshot(): ShortcutSnapshot;
  subscribe(listener: (snapshot: ShortcutSnapshot) => void): () => void;
  destroy(): void;
}

export class ShortcutError extends Error {
  readonly code = 'UIFN_SHORTCUT_INVALID';

  constructor(message: string) {
    super(message);
    this.name = 'ShortcutError';
  }
}

const modifiers = ['Ctrl', 'Alt', 'Shift', 'Meta'] as const;
type Modifier = typeof modifiers[number];
const modifierNames: Readonly<Record<string, Modifier>> = {
  ctrl: 'Ctrl', alt: 'Alt', option: 'Alt', shift: 'Shift', meta: 'Meta',
};
const modifierOnlyKeys = new Set([
  'Alt', 'AltGraph', 'CapsLock', 'Control', 'Fn', 'FnLock', 'Hyper', 'Meta', 'NumLock',
  'OS', 'ScrollLock', 'Shift', 'Super', 'Symbol', 'SymbolLock',
]);
const namedKeys = new Map([
  'Enter', 'Escape', 'Tab', 'Backspace', 'Delete', 'ArrowLeft', 'ArrowRight',
  'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown',
  ...Array.from({ length: 12 }, (_, index) => `F${index + 1}`),
].map((key) => [key.toLowerCase(), key]));
namedKeys.set('space', ' ');
const namedKeyValues = new Set(namedKeys.values());
const nonTextInputs = new Set([
  'button', 'checkbox', 'color', 'file', 'hidden', 'image', 'radio', 'range', 'reset', 'submit',
]);
const printableCharacter = /^[^\p{C}\p{Z}]$/u;

interface Step {
  readonly key: string;
  readonly sourceKey: string;
  readonly modifiers: ReadonlySet<Modifier>;
}

interface RegisteredShortcut extends ShortcutRegistration {
  readonly scope: string;
  readonly steps: readonly Step[];
}

interface PendingChord {
  readonly candidates: readonly RegisteredShortcut[];
  readonly entered: readonly string[];
  readonly deadline: number;
  readonly inputPrefix: boolean;
}

function normalizeKey(key: string): string | undefined {
  if (key === ' ') return key;
  return namedKeys.get(key.toLowerCase()) ?? (printableCharacter.test(key) ? key.toLowerCase() : undefined);
}

function parseStep(source: string, apple: boolean): Step {
  const tokens = source.trim().split(/\s*\+\s*/);
  if (tokens.at(-1) === '' && tokens.at(-2) === '') tokens.splice(-2, 2, '+');
  const sourceKey = tokens.pop() ?? '';
  const key = normalizeKey(sourceKey);
  const stepModifiers = new Set<Modifier>();
  if (!key) throw new ShortcutError(`Invalid shortcut key in "${source}".`);
  for (const token of tokens) {
    const name = token.toLowerCase();
    const modifier = name === 'mod' ? (apple ? 'Meta' : 'Ctrl') : modifierNames[name];
    if (!modifier || !modifiers.includes(modifier) || stepModifiers.has(modifier)) {
      throw new ShortcutError(`Invalid or repeated shortcut modifier in "${source}".`);
    }
    stepModifiers.add(modifier);
  }
  return { key, sourceKey, modifiers: stepModifiers };
}

function eventStep(event: KeyboardEvent): Step | undefined {
  const key = typeof event.key === 'string' ? normalizeKey(event.key) : undefined;
  if (!key) return undefined;
  const pressed = new Set<Modifier>();
  if (event.ctrlKey) pressed.add('Ctrl');
  if (event.altKey) pressed.add('Alt');
  if (event.shiftKey) pressed.add('Shift');
  if (event.metaKey) pressed.add('Meta');
  return { key, sourceKey: event.key, modifiers: pressed };
}

function isPrintable(key: string): boolean {
  return key === ' ' || !namedKeyValues.has(key);
}

function hasImplicitShift(key: string): boolean {
  // For punctuation like '?', KeyboardEvent.key already includes the shift.
  return printableCharacter.test(key) && key.toUpperCase() === key.toLowerCase();
}

function matchesStep(binding: Step, pressed: Step): boolean {
  return binding.key === pressed.key && modifiers.every((modifier) =>
    binding.modifiers.has(modifier) === pressed.modifiers.has(modifier)
      || (modifier === 'Shift' && pressed.modifiers.has('Shift') && hasImplicitShift(pressed.key)),
  );
}

function describeStep(step: Step, apple: boolean): string {
  const symbols: Record<Modifier, string> = { Ctrl: '⌃', Alt: '⌥', Shift: '⇧', Meta: '⌘' };
  const labels = modifiers.filter((modifier) => step.modifiers.has(modifier));
  let key = step.key === ' ' ? 'Space' : step.key;
  if (printableCharacter.test(step.sourceKey)) {
    if (!printableCharacter.test(key)) key = step.sourceKey;
    const upper = key.toUpperCase();
    if (normalizeKey(upper) === step.key) key = upper;
  }
  return apple ? labels.map((modifier) => symbols[modifier]).join('') + key : [...labels, key].join('+');
}

function isTextEntry(event: KeyboardEvent): boolean {
  const path = event.composedPath();
  for (const node of path.length ? path : [event.target]) {
    const element = node as HTMLElement | null;
    if (!element?.localName) continue;
    if (element.isContentEditable || element.localName === 'textarea') return true;
    if (element.localName === 'input' && !nonTextInputs.has((element as HTMLInputElement).type)) return true;
    if (element.getAttribute?.('role') === 'textbox') return true;
  }
  return false;
}

function acceptsInputPrefix(step: Step): boolean {
  // Shift alone still produces text when the underlying key is printable.
  return !isPrintable(step.key) || modifiers.some((modifier) => modifier !== 'Shift' && step.modifiers.has(modifier));
}

function findConflicts(shortcuts: Iterable<RegisteredShortcut>): readonly ShortcutConflict[] {
  const entries = [...shortcuts];
  const conflicts: ShortcutConflict[] = [];
  entries.forEach((first, index) => {
    for (const second of entries.slice(index + 1)) {
      if (first.scope !== second.scope) continue;
      const shorter = Math.min(first.steps.length, second.steps.length);
      if (!first.steps.slice(0, shorter).every((step, position) =>
        matchesStep(step, second.steps[position]) || matchesStep(second.steps[position], step),
      )) continue;
      conflicts.push(Object.freeze({
        scope: first.scope,
        ids: Object.freeze([first.id, second.id] as const),
        kind: first.steps.length === second.steps.length ? 'duplicate' : 'prefix',
      }));
    }
  });
  return Object.freeze(conflicts);
}

/** Listen for a deliberately limited set of keyboard shortcuts on the supplied target. */
export function createShortcuts(target: EventTarget, options: ShortcutOptions = {}): ShortcutRegistry {
  const apple = options.platform === undefined
    ? /Mac|iPhone|iPad|iPod/i.test(globalThis.navigator?.platform || globalThis.navigator?.userAgent || '')
    : options.platform === 'apple';
  const chordTimeoutMs = options.chordTimeoutMs ?? 1_000;
  if (!Number.isFinite(chordTimeoutMs) || chordTimeoutMs <= 0 || chordTimeoutMs > 2_147_483_647) {
    throw new ShortcutError('Chord timeout is outside the supported timer range.');
  }

  const shortcuts = new Map<string, RegisteredShortcut>();
  const scopes = [{ name: 'app' }];
  const listeners = new Set<(snapshot: ShortcutSnapshot) => void>();
  let conflicts = findConflicts(shortcuts.values());
  let pending: PendingChord | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let destroyed = false;

  function makeSnapshot(): ShortcutSnapshot {
    const chord = pending;
    return Object.freeze({
      scopes: Object.freeze(scopes.map(({ name }) => name)),
      conflicts,
      pending: chord && Object.freeze({
        entered: Object.freeze([...chord.entered]),
        next: Object.freeze([...new Set(chord.candidates.map(({ steps }) => describeStep(steps[chord.entered.length], apple)))]),
      }),
    });
  }
  let snapshot = makeSnapshot();

  function notifyListener(listener: (value: ShortcutSnapshot) => void, value: ShortcutSnapshot): void {
    try {
      listener(value);
    } catch (error) {
      console.error('UIfn shortcut subscriber failed.', error);
    }
  }

  function notify(value: ShortcutSnapshot): void {
    for (const listener of [...listeners]) {
      if (snapshot !== value) break;
      if (listeners.has(listener)) notifyListener(listener, value);
    }
  }

  function publish(): void {
    snapshot = makeSnapshot();
    notify(snapshot);
  }

  function clearPending(): void {
    clearTimeout(timer);
    timer = undefined;
    pending = null;
  }

  function highestScope(candidates: readonly RegisteredShortcut[]): RegisteredShortcut[] {
    for (let index = scopes.length - 1; index >= 0; index--) {
      const { name } = scopes[index];
      const scoped = candidates.filter(({ scope }) => scope === name);
      if (scoped.length) return scoped;
    }
    return [];
  }

  function handleKeyDown(raw: Event): void {
    const event = raw as KeyboardEvent;
    // Some IMEs still identify the commit key using the legacy key code.
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.repeat
        || event.getModifierState?.('AltGraph')) return;
    const pressed = eventStep(event);
    if (!pressed) {
      if (pending && !modifierOnlyKeys.has(event.key)) {
        clearPending();
        publish();
      }
      return;
    }
    const inInput = isTextEntry(event);
    const matching = (entries: Iterable<RegisteredShortcut>, index: number) => {
      const candidates = [...entries].filter((shortcut) => matchesStep(shortcut.steps[index], pressed));
      const selected = highestScope(candidates);
      const complete = selected.filter(({ steps }) => steps.length === index + 1);
      return { candidates, selected, complete };
    };
    const now = performance.now();
    const previous = pending;
    const continuing = previous && previous.deadline > now && (!inInput || previous.inputPrefix) ? previous : null;
    let entered = continuing?.entered ?? [];
    let match = matching(continuing?.candidates ?? [], entered.length);
    const preferred = match.complete.length ? match.complete : match.selected;
    let inputPrefix = continuing?.inputPrefix ?? acceptsInputPrefix(pressed);
    clearPending();
    if (!preferred.length || (inInput && !preferred.some(({ allowInInput }) => allowInInput === true))) {
      entered = [];
      inputPrefix = acceptsInputPrefix(pressed);
      const activeScopes = new Set(scopes.map(({ name }) => name));
      match = matching([...shortcuts.values()].filter(({ scope }) => activeScopes.has(scope)), 0);
    }
    const { candidates, complete, selected } = match;
    const stepCount = entered.length + 1;
    const eligible = (shortcut: RegisteredShortcut) => !inInput || (shortcut.allowInInput === true && inputPrefix);
    if (complete.length || !selected.some(eligible)) {
      const completion = previous ? makeSnapshot() : null;
      if (completion) snapshot = completion;
      try {
        if (complete.length === 1 && eligible(complete[0])) {
          event.preventDefault();
          complete[0].run(event);
        }
      } finally {
        if (completion) notify(completion);
      }
      return;
    }
    event.preventDefault();
    pending = {
      candidates: candidates.filter(({ steps }) => steps.length > stepCount),
      entered: [...entered, describeStep(pressed, apple)],
      deadline: now + chordTimeoutMs,
      inputPrefix,
    };
    timer = setTimeout(() => { clearPending(); publish(); }, chordTimeoutMs);
    publish();
  }

  target.addEventListener('keydown', handleKeyDown);

  return {
    register(definition) {
      const id = definition.id.trim();
      const scope = definition.scope?.trim() ?? 'app';
      const sources = definition.keys.split(/\s+then\s+/i);
      if (destroyed || !id || !scope || shortcuts.has(id) || sources.length > 3) {
        throw new ShortcutError('Invalid shortcut registration.');
      }
      const steps = sources.map((source) => parseStep(source, apple));
      const shortcut = { ...definition, id, scope, steps };
      shortcuts.set(id, shortcut);
      clearPending();
      conflicts = findConflicts(shortcuts.values());
      publish();
      return () => {
        if (shortcuts.get(id) !== shortcut) return;
        shortcuts.delete(id);
        clearPending();
        conflicts = findConflicts(shortcuts.values());
        publish();
      };
    },
    pushScope(name) {
      const scope = { name: name.trim() };
      if (destroyed || !scope.name) throw new ShortcutError('Invalid shortcut scope.');
      scopes.push(scope);
      clearPending();
      publish();
      return () => {
        const index = scopes.indexOf(scope);
        if (index === -1) return;
        scopes.splice(index, 1);
        clearPending();
        publish();
      };
    },
    describeShortcut(id) {
      return shortcuts.get(id)?.steps.map((step) => describeStep(step, apple)).join(' then ');
    },
    getSnapshot: () => snapshot,
    subscribe(listener) {
      if (destroyed) return () => undefined;
      const subscription = (value: ShortcutSnapshot) => listener(value);
      listeners.add(subscription);
      notifyListener(subscription, snapshot);
      return () => { listeners.delete(subscription); };
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      target.removeEventListener('keydown', handleKeyDown);
      clearPending();
      shortcuts.clear();
      scopes.splice(1);
      conflicts = findConflicts(shortcuts.values());
      snapshot = makeSnapshot();
      // Subscribers hear the emptied registry once, so a hint that outlives it stops showing its label. One that
      // unsubscribed meanwhile (from an earlier subscriber) hears nothing.
      const final = snapshot;
      for (const listener of [...listeners]) {
        if (listeners.delete(listener)) notifyListener(listener, final);
      }
    },
  };
}
