import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createShortcuts, type ShortcutRegistry } from './shortcuts';

describe('createShortcuts', () => {
  let target: EventTarget;
  let shortcuts: ShortcutRegistry;

  beforeEach(() => {
    vi.useFakeTimers();
    target = new EventTarget();
    shortcuts = createShortcuts(target, { platform: 'other' });
  });

  afterEach(() => {
    shortcuts.destroy();
    vi.useRealTimers();
  });

  function press(key: string, flags: Partial<KeyboardEvent> = {}, path: unknown[] = []): Event {
    const event = Object.assign(new Event('keydown', { cancelable: true }), {
      key,
      ...flags,
      composedPath: () => path,
    });
    target.dispatchEvent(event);
    return event;
  }

  const namedKeys = [
    'Enter', 'Escape', 'Tab', 'Space', 'Backspace', 'Delete', 'ArrowUp', 'ArrowDown',
    'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown',
    ...Array.from({ length: 12 }, (_, index) => `F${index + 1}`),
  ];

  it.each(namedKeys)('accepts the named key %s', (key) => {
    const run = vi.fn();
    shortcuts.register({ id: 'named-key', keys: key, run });
    expect(press(key === 'Space' ? ' ' : key).defaultPrevented).toBe(true);
    expect(run).toHaveBeenCalledOnce();
  });

  it.each([
    { keys: 'Mod+K', key: 'k', flags: { ctrlKey: true }, label: 'Ctrl+K' },
    { keys: 'Ctrl+K', key: 'k', flags: { ctrlKey: true }, label: 'Ctrl+K' },
    { keys: 'Alt+K', key: 'k', flags: { altKey: true }, label: 'Alt+K' },
    { keys: 'Option+K', key: 'k', flags: { altKey: true }, label: 'Alt+K' },
    { keys: 'Shift+K', key: 'K', flags: { shiftKey: true }, label: 'Shift+K' },
    { keys: 'Meta+K', key: 'k', flags: { metaKey: true }, label: 'Meta+K' },
    { keys: 'Ctrl+Shift+K', key: 'K', flags: { ctrlKey: true, shiftKey: true }, label: 'Ctrl+Shift+K' },
    { keys: '?', key: '?', flags: { shiftKey: true }, label: '?' },
    { keys: 'Ctrl++', key: '+', flags: { ctrlKey: true, shiftKey: true }, label: 'Ctrl++' },
    { keys: 'é', key: 'é', flags: {}, label: 'É' },
    { keys: 'İ', key: 'İ', flags: {}, label: 'İ' },
    { keys: '🙂', key: '🙂', flags: {}, label: '🙂' },
  ])('matches $keys by KeyboardEvent.key and describes it as $label', ({ keys, key, flags, label }) => {
    const run = vi.fn();
    shortcuts.register({ id: 'match', keys, run });
    const event = press(key, flags);
    expect(run).toHaveBeenCalledWith(event);
    expect(shortcuts.describeShortcut('match')).toBe(label);
  });

  it('uses Meta for Mod and labels it on Apple platforms', () => {
    shortcuts.destroy();
    shortcuts = createShortcuts(target, { platform: 'apple' });
    const run = vi.fn();
    shortcuts.register({ id: 'palette', keys: 'Mod+K', run });
    expect(press('k', { ctrlKey: true }).defaultPrevented).toBe(false);
    expect(press('k', { metaKey: true }).defaultPrevented).toBe(true);
    expect(run).toHaveBeenCalledOnce();
    expect(shortcuts.describeShortcut('palette')).toBe('⌘K');
  });

  it('preserves a printable label whose uppercase would match a different key', () => {
    const ordinary = vi.fn();
    const final = vi.fn();
    shortcuts.register({ id: 'ordinary-sigma', keys: 'σ', run: ordinary });
    shortcuts.register({ id: 'final-sigma', keys: 'ς', run: final });
    expect(shortcuts.describeShortcut('ordinary-sigma')).toBe('Σ');
    expect(shortcuts.describeShortcut('final-sigma')).toBe('ς');
    press('ς');
    expect(final).toHaveBeenCalledOnce();
    expect(ordinary).not.toHaveBeenCalled();
  });

  it.each(['', 'Mod', 'F13', 'Esc', 'Unknown+K', 'Ctrl+Ctrl+K', 'Mod+Ctrl+K', 'Ctrl+', 'G then', 'G then L then P then Q'])(
    'rejects the unsupported shortcut %j',
    (keys) => {
      expect(() => shortcuts.register({ id: 'invalid', keys, run: vi.fn() }))
        .toThrow(expect.objectContaining({ code: 'UIFN_SHORTCUT_INVALID' }));
    },
  );

  it('reports partial three-step chords and starts a new timeout for each step', () => {
    const run = vi.fn();
    shortcuts.register({ id: 'layers', keys: 'G then L then P', run });
    expect(press('g').defaultPrevented).toBe(true);
    expect(shortcuts.getSnapshot().pending).toEqual({ entered: ['G'], next: ['L'] });
    vi.advanceTimersByTime(900);
    press('l');
    vi.advanceTimersByTime(900);
    expect(shortcuts.getSnapshot().pending).toEqual({ entered: ['G', 'L'], next: ['P'] });
    press('p');
    expect(run).toHaveBeenCalledOnce();
    expect(shortcuts.getSnapshot().pending).toBeNull();
  });

  it('expires a partial chord and lets a mismatched key start another shortcut', () => {
    shortcuts.destroy();
    shortcuts = createShortcuts(target, { chordTimeoutMs: 200 });
    const run = vi.fn();
    const fallback = vi.fn();
    shortcuts.register({ id: 'layers', keys: 'G then L', run });
    shortcuts.register({ id: 'panel', keys: 'P', run: fallback });
    const changes = vi.fn();
    shortcuts.subscribe(changes);
    press('g');
    vi.advanceTimersByTime(200);
    expect(changes).toHaveBeenLastCalledWith(expect.objectContaining({ pending: null }));
    expect(press('l').defaultPrevented).toBe(false);
    press('g');
    press('p');
    expect(run).not.toHaveBeenCalled();
    expect(fallback).toHaveBeenCalledOnce();
  });

  it('checks the deadline even when the timer callback was delayed', () => {
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
    try {
      const run = vi.fn();
      shortcuts.register({ id: 'layers', keys: 'G then L', run });
      press('g');
      clock.mockReturnValue(1_001);
      expect(press('l').defaultPrevented).toBe(false);
      expect(run).not.toHaveBeenCalled();
      expect(shortcuts.getSnapshot().pending).toBeNull();
    } finally {
      clock.mockRestore();
    }
  });

  it('lets an unsupported key interrupt a chord while ignoring modifier-only keydowns', () => {
    const run = vi.fn();
    shortcuts.register({ id: 'layers', keys: 'G then L', run });
    press('g');
    press('Shift', { shiftKey: true });
    expect(shortcuts.getSnapshot().pending?.entered).toEqual(['G']);
    press('Insert');
    expect(shortcuts.getSnapshot().pending).toBeNull();
    expect(press('l').defaultPrevented).toBe(false);
    expect(run).not.toHaveBeenCalled();
  });

  it('shadows matching lower scopes and restores them when the upper layer is removed', () => {
    const app = vi.fn();
    const dialog = vi.fn();
    const fallback = vi.fn();
    shortcuts.register({ id: 'app-palette', keys: 'Mod+K', run: app });
    shortcuts.register({ id: 'dialog-palette', keys: 'Mod+K', scope: 'dialog', run: dialog });
    shortcuts.register({ id: 'app-help', keys: '?', run: fallback });
    const pop = shortcuts.pushScope('dialog');
    press('k', { ctrlKey: true });
    press('?');
    expect(dialog).toHaveBeenCalledOnce();
    expect(fallback).toHaveBeenCalledOnce();
    expect(app).not.toHaveBeenCalled();
    expect(shortcuts.getSnapshot().conflicts).toEqual([]);
    pop();
    press('k', { ctrlKey: true });
    expect(app).toHaveBeenCalledOnce();
  });

  it('keeps a lower-layer chord when a shared prefix has an unassigned continuation', () => {
    const layout = vi.fn();
    const panel = vi.fn();
    shortcuts.register({ id: 'layout', keys: 'G then L', scope: 'dialog', run: layout });
    shortcuts.register({ id: 'panel', keys: 'G then P', run: panel });
    shortcuts.pushScope('dialog');
    press('g');
    expect(shortcuts.getSnapshot().pending?.next).toEqual(expect.arrayContaining(['L', 'P']));
    press('p');
    expect(panel).toHaveBeenCalledOnce();
    expect(layout).not.toHaveBeenCalled();
  });

  it.each(['app', 'dialog'])('protects text input when a duplicate or the %s scope claims the key', (scope) => {
    const blocked = vi.fn();
    const optedIn = vi.fn();
    shortcuts.register({ id: 'app', keys: 'Mod+K', allowInInput: true, run: optedIn });
    shortcuts.register({ id: 'claimed', keys: 'Mod+K', scope, run: blocked });
    if (scope === 'dialog') shortcuts.pushScope(scope);
    const result = press('k', { ctrlKey: true }, [{ localName: 'textarea' }]);
    expect(result.defaultPrevented).toBe(false);
    expect(blocked).not.toHaveBeenCalled();
    expect(optedIn).not.toHaveBeenCalled();
  });

  it.each([
    { localName: 'input', type: 'search' },
    { localName: 'textarea' },
    { localName: 'span', isContentEditable: true },
    { localName: 'div', getAttribute: () => 'textbox' },
  ])('protects text input on $localName while allowing an opted-in modified key', (element) => {
    const optedOut = vi.fn();
    const optedIn = vi.fn();
    const printed = vi.fn();
    shortcuts.register({ id: 'panel', keys: 'Mod+P', run: optedOut });
    shortcuts.register({ id: 'help', keys: 'Mod+K', allowInInput: true, run: optedIn });
    shortcuts.register({ id: 'printable', keys: '?', allowInInput: true, run: printed });
    expect(press('p', { ctrlKey: true }, [element]).defaultPrevented).toBe(false);
    expect(press('?', { shiftKey: true }, [element]).defaultPrevented).toBe(false);
    expect(press('k', { ctrlKey: true }, [element]).defaultPrevented).toBe(true);
    expect(optedOut).not.toHaveBeenCalled();
    expect(printed).not.toHaveBeenCalled();
    expect(optedIn).toHaveBeenCalledOnce();
  });

  it('can complete an opted-in chord in a text field', () => {
    const run = vi.fn();
    const input = { localName: 'input', type: 'text' };
    shortcuts.register({ id: 'layout', keys: 'Mod+K then L', allowInInput: true, run });
    press('k', { ctrlKey: true }, [input]);
    expect(press('l', {}, [input]).defaultPrevented).toBe(true);
    expect(run).toHaveBeenCalledOnce();
  });

  it('leaves plain typing alone even when the letters begin an opted-in chord', () => {
    const run = vi.fn();
    shortcuts.register({ id: 'layout', keys: 'G then L', allowInInput: true, run });
    const input = [{ localName: 'textarea' }];
    expect(press('g', {}, input).defaultPrevented).toBe(false);
    expect(press('l', {}, input).defaultPrevented).toBe(false);
    expect(shortcuts.getSnapshot().pending).toBeNull();
    expect(run).not.toHaveBeenCalled();
  });

  it('does not consume text after an opted-in bare chord prefix was entered outside a text field', () => {
    const run = vi.fn();
    shortcuts.register({ id: 'layout', keys: 'G then L', allowInInput: true, run });
    expect(press('g').defaultPrevented).toBe(true);
    expect(press('l', {}, [{ localName: 'textarea' }]).defaultPrevented).toBe(false);
    expect(run).not.toHaveBeenCalled();
  });

  it.each([
    { prefix: 'G', key: 'g', flags: {}, allowInInput: true },
    { prefix: 'Ctrl+G', key: 'g', flags: { ctrlKey: true }, allowInInput: false },
  ])('matches a fresh shortcut when the pending $prefix chord cannot continue in a text field', ({ prefix, key, flags, allowInInput }) => {
    const chord = vi.fn();
    const standalone = vi.fn();
    shortcuts.register({ id: 'chord', keys: `${prefix} then Ctrl+K`, allowInInput, run: chord });
    shortcuts.register({ id: 'standalone', keys: 'Ctrl+K', allowInInput: true, run: standalone });
    press(key, flags);
    press('k', { ctrlKey: true }, [{ localName: 'textarea' }]);
    expect(chord).not.toHaveBeenCalled();
    expect(standalone).toHaveBeenCalledOnce();
  });

  it('checks the shorter completion before continuing a chord in a text field', () => {
    const short = vi.fn();
    const long = vi.fn();
    const standalone = vi.fn();
    shortcuts.register({ id: 'short', keys: 'Ctrl+K then Ctrl+S', run: short });
    shortcuts.register({ id: 'long', keys: 'Ctrl+K then Ctrl+S then D', allowInInput: true, run: long });
    shortcuts.register({ id: 'standalone', keys: 'Ctrl+S', allowInInput: true, run: standalone });
    const input = [{ localName: 'textarea' }];
    press('k', { ctrlKey: true }, input);
    press('s', { ctrlKey: true }, input);
    expect(standalone).toHaveBeenCalledOnce();
    expect(short).not.toHaveBeenCalled();
    expect(long).not.toHaveBeenCalled();
    expect(shortcuts.getSnapshot().pending).toBeNull();
  });

  it('leaves AltGraph text entry alone when it also sets Ctrl and Alt', () => {
    const run = vi.fn();
    shortcuts.register({ id: 'at-sign', keys: 'Ctrl+Alt+@', allowInInput: true, run });
    expect(press('@', {
      ctrlKey: true,
      altKey: true,
      getModifierState: (modifier) => modifier === 'AltGraph',
    }, [{ localName: 'textarea' }]).defaultPrevented).toBe(false);
    expect(run).not.toHaveBeenCalled();
  });

  it('does not take keys from a pending chord during composition or a repeated keydown', () => {
    const run = vi.fn();
    shortcuts.register({ id: 'layers', keys: 'G then G', run });
    press('g');
    expect(press('g', { isComposing: true }).defaultPrevented).toBe(false);
    expect(press('g', { repeat: true }).defaultPrevented).toBe(false);
    expect(shortcuts.getSnapshot().pending?.entered).toEqual(['G']);
    press('g');
    expect(run).toHaveBeenCalledOnce();
  });

  it('ignores an IME commit even after isComposing is false', () => {
    const run = vi.fn();
    shortcuts.register({ id: 'commit', keys: 'Enter', allowInInput: true, run });
    expect(press('Enter', { keyCode: 229, isComposing: false }, [{ localName: 'textarea' }]).defaultPrevented).toBe(false);
    expect(run).not.toHaveBeenCalled();
  });

  it('runs a completed chord before notifying subscribers that may destroy the registry', () => {
    const events: string[] = [];
    shortcuts.register({ id: 'layout', keys: 'G then L', run: () => events.push('run') });
    press('g');
    shortcuts.subscribe(({ pending }) => {
      if (pending) return;
      events.push('complete');
      shortcuts.destroy();
    });
    press('l');
    // The second notice is the destroyed registry's own: it tells each subscriber once that it is empty.
    expect(events).toEqual(['run', 'complete', 'complete']);
  });

  it('returns a usable disposer if a subscriber throws during registration', () => {
    const report = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const run = vi.fn();
      shortcuts.register({ id: 'first', keys: 'G', run });
      shortcuts.subscribe(({ conflicts }) => {
        if (conflicts.length) throw new Error('test-subscriber-failed');
      });
      const dispose = shortcuts.register({ id: 'second', keys: 'G', run: vi.fn() });
      expect(report).toHaveBeenCalledOnce();
      dispose();
      expect(press('g').defaultPrevented).toBe(true);
      expect(run).toHaveBeenCalledOnce();
    } finally {
      report.mockRestore();
    }
  });

  it('keeps independent subscriptions for the same callback', () => {
    const listener = vi.fn();
    const first = shortcuts.subscribe(listener);
    const second = shortcuts.subscribe(listener);
    expect(listener).toHaveBeenCalledTimes(2);
    listener.mockClear();
    first();
    shortcuts.pushScope('dialog');
    expect(listener).toHaveBeenCalledOnce();
    second();
    shortcuts.pushScope('drawer');
    expect(listener).toHaveBeenCalledOnce();
  });

  it('reports same-scope duplicate and prefix conflicts and runs no ambiguous handler', () => {
    const first = vi.fn();
    const second = vi.fn();
    const chord = vi.fn();
    const remove = shortcuts.register({ id: 'first', keys: 'G', run: first });
    shortcuts.register({ id: 'second', keys: 'G', run: second });
    shortcuts.register({ id: 'chord', keys: 'G then L', run: chord });
    expect(shortcuts.getSnapshot().conflicts).toEqual([
      { scope: 'app', ids: ['first', 'second'], kind: 'duplicate' },
      { scope: 'app', ids: ['first', 'chord'], kind: 'prefix' },
      { scope: 'app', ids: ['second', 'chord'], kind: 'prefix' },
    ]);
    expect(press('g').defaultPrevented).toBe(false);
    expect(first).not.toHaveBeenCalled();
    expect(second).not.toHaveBeenCalled();
    remove();
    press('g');
    expect(second).toHaveBeenCalledOnce();
    expect(chord).not.toHaveBeenCalled();
  });

  it('clears pending chords on scope changes and destroys its listener', () => {
    const run = vi.fn();
    const dispose = shortcuts.register({ id: 'layers', keys: 'G then L', run });
    press('g');
    shortcuts.pushScope('dialog');
    expect(shortcuts.getSnapshot().pending).toBeNull();
    dispose();
    shortcuts.register({ id: 'layers', keys: 'L', run });
    dispose();
    press('l');
    expect(run).toHaveBeenCalledOnce();
    shortcuts.destroy();
    press('l');
    expect(run).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('tells subscribers once when it is destroyed, so labels read after it are gone', () => {
    shortcuts.register({ id: 'palette', keys: 'Mod+K', run: vi.fn() });
    const labels: (string | undefined)[] = [];
    let unsubscribeLate = () => {};
    shortcuts.subscribe(() => {
      labels.push(shortcuts.describeShortcut('palette'));
      if (labels.length === 2) unsubscribeLate();
    });
    const late = vi.fn();
    unsubscribeLate = shortcuts.subscribe(late);
    late.mockClear();
    shortcuts.destroy();
    expect(labels).toEqual(['Ctrl+K', undefined]);
    expect(late).not.toHaveBeenCalled();
    const after = vi.fn();
    shortcuts.subscribe(after);
    shortcuts.destroy();
    expect(after).not.toHaveBeenCalled();
  });
});
