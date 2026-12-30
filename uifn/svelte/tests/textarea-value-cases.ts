import { cleanup, render, screen } from '@testing-library/svelte';
import type { Component } from 'svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import TextValueHarness from './fixtures/TextValueHarness.svelte';
import { serverContainer, useSsrHarness } from './ssr-support';
import { settle, watchWrites, type Field } from './typing-support';

type Text = string | null | undefined;
type Element = 'input' | 'textarea';
interface Setup {
  mode: 'bind' | 'value' | 'fixed' | 'none' | 'spread';
  text?: Text;
  field?: Record<string, unknown>;
  onReset?: { text: Text; click: boolean };
  cancelReset?: boolean | (() => boolean);
  take?: (text: string) => Text;
  listenWith?: string;
  defaultByAction?: boolean;
}
interface App { set(text: Text): void; update(): void; swap(): void; setField(field: Setup['field']): void }

const noValue: Text[] = [undefined, null];
const cleared: Text[] = [undefined, null, ''];
const defaults = [undefined, 'start'];
const cross = <A, B>(left: readonly A[], right: readonly B[]) => left.flatMap((a) => right.map((b) => [a, b] as const));

/**
 * What an Input and a Textarea show, send and tell the app. The headless and the styled parts run the same cases:
 * `ssrEntry` renders the harness with the same parts on the server.
 */
export function describeTextValue(parts: string, roots: Record<Element, Component<any>>, ssrEntry: string) {
  const { renderSsr, hydrateStrict } = useSsrHarness(ssrEntry, 'renderTextValueSsr', TextValueHarness);
  afterEach(() => cleanup());

  const field = () => screen.getByTestId<Field>('field');
  const form = () => screen.getByTestId<HTMLFormElement>('form');
  const appText = () => JSON.parse(screen.getByTestId('app').textContent!) as string | null;
  /** On screen and in the form data. */
  const shown = () => {
    const sent = new FormData(form()).get('field');
    expect(sent).toBe(field().value);
    return sent;
  };
  const type = (text: string) => watchWrites(field()).type(text);
  // The browser resets the fields after the listeners; the parts put the app's text back in a task after that.
  const reset = async () => {
    form().reset();
    await settle();
    await new Promise((resolve) => { setTimeout(resolve, 0); });
    await settle();
  };

  describe.each(
    cross(['textarea', 'input'] as const, [[false, false], [false, true], [true, false], [true, true]] as const)
      .map(([element, [hydrated, drawn]]) => ({ element, hydrated, drawn })),
  )(`the ${parts} $element (hydrated: $hydrated, drawn by the app: $drawn)`, ({ element, hydrated, drawn }) => {
    const show = async (setup: Setup, early?: string) => {
      const report = vi.fn();
      const props = { ...setup, element, drawn, Control: roots[element], report };
      let app: App;
      let hydration: ReturnType<typeof hydrateStrict> | undefined;
      if (hydrated) {
        const container = serverContainer(renderSsr({ ...props, Control: undefined }));
        if (early !== undefined) field().value = early;
        hydration = hydrateStrict(container, props);
        app = hydration.app as unknown as App;
      } else app = render(TextValueHarness, { props }).component as unknown as App;
      await settle();
      hydration?.assertQuiet();
      const act = (action: (app: App) => void) => async () => {
        action(app);
        await settle();
      };
      return { report, set: (text: Text) => act(() => app.set(text))(), update: act(() => app.update()), swap: act(() => app.swap()), setField: (next: Setup['field']) => act(() => app.setField(next))() };
    };

    it.each(cross(['none', 'spread', 'value', 'bind'] as const, defaults))(
      'keeps typed text when another prop changes (%s without a value, defaultValue %j)',
      async (mode, defaultValue) => {
        const { update, report } = await show({ mode, field: { defaultValue } });
        for (const text of ['typed', '', 'typed again']) {
          await type(text);
          await update();
          expect(shown()).toBe(text);
        }
        expect(report.mock.calls).toEqual([['typed'], [''], ['typed again']]);
        expect(appText()).toBe(mode === 'bind' || mode === 'value' ? 'typed again' : null);
      },
    );

    it.each(cross(['bind', 'value'] as const, cross([undefined, null, '', 'text'], cross(cleared, defaults))))(
      'is empty once the app clears typed text (%s, [start, [cleared with, defaultValue]] %j)',
      async (mode, [text, [clearWith, defaultValue]]) => {
        const { set, update } = await show({ mode, text, field: { defaultValue } });
        for (const typed of ['typed', 'typed again']) {
          await type(typed);
          expect([shown(), appText()]).toEqual([typed, typed]);
          await set(clearWith);
          expect([shown(), appText()]).toEqual(['', clearWith ?? null]);
          await set(clearWith);
          await update();
          expect(shown()).toBe('');
        }
      },
    );

    it.each(cross(cleared, defaults))('is empty when the app that binds it clears it while it is told (%j, defaultValue %j)', async (clearWith, defaultValue) => {
      const { update } = await show({ mode: 'bind', field: { defaultValue }, take: (text) => (text === 'send' ? clearWith : text) });
      for (const text of ['a', 'send']) await type(text);
      expect(shown()).toBe('');
      await type('send');
      expect(shown()).toBe('');
      await update();
      expect([shown(), appText()]).toEqual(['', clearWith ?? null]);
    });

    it.each(cross(['none', 'spread', 'bind', 'value'] as const, defaults))(
      'goes back to the defaultValue on a reset, also after an update (%s without a value, defaultValue %j)',
      async (mode, defaultValue) => {
        const { update } = await show({ mode, field: { defaultValue } });
        for (const text of ['typed', 'typed again']) {
          await type(text);
          await reset();
          expect(shown()).toBe(defaultValue ?? '');
          await update();
          expect(shown()).toBe(defaultValue ?? '');
        }
      },
    );

    it.runIf(drawn).each([['', ''], ['typed', ''], ['typed', 'typed']])(
      'keeps the user edit %j when a field swapped in with default %j gets a new default',
      async (text, swapDefault) => {
        const fieldType = element === 'input' ? { type: 'text' } : {};
        const { setField, swap } = await show({ mode: 'none', field: { ...fieldType, defaultValue: 'start' } });
        const original = field();
        expect(shown()).toBe('start');
        await type(text);
        await setField({ ...fieldType, defaultValue: swapDefault });
        await swap();
        expect(field()).not.toBe(original);
        expect(field().defaultValue).toBe(swapDefault);
        expect([shown(), appText()]).toEqual([text, null]);

        await setField({ ...fieldType, defaultValue: 'updated' });
        expect(field().defaultValue).toBe('updated');
        expect(shown()).toBe(text);
      },
    );

    it.runIf(element === 'input' && drawn)('keeps a cleared date input empty after a swap with an invalid default', async () => {
      const invalidDefault = '2026-12-24T00:00';
      const { setField, swap } = await show({ mode: 'none', field: { type: 'date', defaultValue: invalidDefault } });
      const original = field();
      expect([original.defaultValue, shown()]).toEqual([invalidDefault, '']);
      await type('2026-12-25');
      expect(shown()).toBe('2026-12-25');
      await type('');
      expect(shown()).toBe('');

      await swap();
      expect(field()).not.toBe(original);
      expect([field().defaultValue, shown()]).toEqual([invalidDefault, '']);

      await setField({ type: 'date', defaultValue: '2026-12-31' });
      expect(field().defaultValue).toBe('2026-12-31');
      expect(shown()).toBe('');
    });

    it.runIf(element === 'textarea' && drawn).each([['untouched', false], ['emptied and reset', true]] as const)(
      'follows a new default after swapping a textarea that was %s',
      async (_state, resetAfterEdit) => {
        const { setField, swap } = await show({ mode: 'none', field: { defaultValue: resetAfterEdit ? 'start' : '' } });
        const original = field();
        if (resetAfterEdit) {
          expect(shown()).toBe('start');
          await type('');
          expect(shown()).toBe('');
          await setField({ defaultValue: '' });
          await reset();
        }
        await swap();
        expect(field()).not.toBe(original);
        expect([field().defaultValue, shown()]).toEqual(['', '']);

        await setField({ defaultValue: 'updated' });
        expect(shown()).toBe('updated');
      },
    );

    it.runIf(element === 'textarea').each(cross(['bind', 'value'] as const, drawn ? [false, true] : [false]))(
      'changes the reset default without rewriting a live edit that matches the old default (%s, swapped: %s)',
      async (mode, swapped) => {
        const { setField, swap } = await show({ mode, defaultByAction: swapped, field: { defaultValue: 'start' } });
        const initial = watchWrites(field());
        await initial.type('draft');
        await initial.type('start', 2);
        expect(initial.writes).toEqual([]);
        if (swapped) {
          const original = field();
          await swap();
          expect(field()).not.toBe(original);
          field().setSelectionRange(2, 2);
        }
        const watched = swapped ? watchWrites(field()) : initial;
        expect([shown(), appText()]).toEqual(['start', 'start']);

        await setField({ defaultValue: 'updated' });
        expect([shown(), appText(), field().selectionStart]).toEqual(['start', 'start', 2]);
        expect(watched.writes).toEqual([]);

        await reset();
        expect([shown(), appText()]).toEqual(['updated', 'start']);
      },
    );

    it.runIf(element === 'textarea')('restores the app value once when a pristine textarea follows its new default', async () => {
      const { setField } = await show({ mode: 'fixed', text: 'start', defaultByAction: true, field: { defaultValue: 'start' } });
      await reset();
      field().focus();
      field().setSelectionRange(2, 2);
      const watched = watchWrites(field());

      await setField({ defaultValue: 'updated' });
      expect([shown(), appText(), field().selectionStart]).toEqual(['start', 'start', 2]);
      expect(watched.writes).toEqual(['start']);

      await reset();
      expect([shown(), appText()]).toEqual(['updated', 'start']);
    });

    it.runIf(element === 'textarea').each(['bind', 'value'] as const)(
      'follows a new default without writing the live value after resetting its own text (%s)',
      async (mode) => {
        const { setField } = await show({ mode, field: { defaultValue: 'start' } });
        await type('draft');
        await reset();
        expect([shown(), appText()]).toEqual(['start', 'draft']);

        const watched = watchWrites(field());
        await setField({ defaultValue: 'updated' });
        expect([shown(), appText()]).toEqual(['updated', 'draft']);
        expect(watched.writes).toEqual([]);
      },
    );

    it('keeps typed text when the app cancels the reset', async () => {
      const { update, swap } = await show({ mode: 'bind', field: { defaultValue: 'start' }, cancelReset: true });
      await type('typed');
      await reset();
      await update();
      await swap();
      expect([shown(), appText()]).toEqual(['typed', 'typed']);
    });

    it.each(defaults)('stays reset when the app cancels a later reset (defaultValue %j)', async (defaultValue) => {
      let cancel = false;
      const { update, swap, set } = await show({ mode: 'bind', field: { defaultValue }, cancelReset: () => cancel });
      await type('typed');
      await reset();
      cancel = true;
      for (const act of [update, swap]) {
        await reset();
        await act();
        expect([shown(), appText()]).toEqual([defaultValue ?? '', 'typed']);
      }
      await set(undefined);
      await reset();
      await swap();
      expect(shown()).toBe('');
    });

    it.each(cross([false, true], cross(['', 'typed'], defaults)))(
      'shows a text the app first stores in its reset handler, also when it is the text typed before (click: %s, [text, defaultValue] %j)',
      async (click, [text, defaultValue]) => {
        const { update } = await show({ mode: 'fixed', field: { defaultValue }, onReset: { text, click } });
        await type(text);
        await reset();
        expect([shown(), appText()]).toEqual([text, text]);
        await update();
        expect([shown(), appText()]).toEqual([text, text]);
      },
    );

    it.each(cross([false, true], noValue))('writes nothing to a field the reset emptied when the app clears it in its reset handler (click: %s, %j)', async (click, clearWith) => {
      const { update } = await show({ mode: 'bind', text: 'stored', onReset: { text: clearWith, click } });
      const watched = watchWrites(field());
      await watched.type('typed');
      await reset();
      await update();
      expect([shown(), appText()]).toEqual(['', null]);
      // Rendering before the reset itself empties the field once; a Textarea with no default needs no other write. An
      // Input's default was the app's text, which the reset can put back.
      if (element === 'textarea') expect(watched.writes).toEqual(click ? [''] : []);
    });

    it('stays empty after the app cleared it when it gets another defaultValue', async () => {
      const { setField } = await show({ mode: 'bind', text: 'stored', onReset: { text: undefined, click: false } });
      await reset();
      for (const defaultValue of ['later', 'last']) {
        await setField({ defaultValue });
        expect(shown()).toBe('');
      }
      await reset();
      expect(shown()).toBe('last');
    });

    it.each(cross(noValue, defaults))('writes nothing when the app takes the value away after a person emptied the field (%j, defaultValue %j)', async (clearWith, defaultValue) => {
      const { set } = await show({ mode: 'bind', text: 'stored', field: { defaultValue } });
      const watched = watchWrites(field());
      await watched.type('');
      await set(clearWith);
      expect([shown(), watched.writes]).toEqual(['', []]);
    });

    it.each(['on:input', 'onInput', 'on'])('tells an app that listens with %s once per edit, after the binding has the text', async (name) => {
      const { report } = await show({ mode: 'bind', listenWith: name });
      for (const text of ['typed', 'typed again']) await type(text);
      expect(report.mock.calls).toEqual([['typed'], ['typed again']]);
    });

    // `click`: the page renders between the listener and the reset itself.
    it.each(cross([false, true], cross([undefined, 'stored'], cross([...cleared, 'other'], defaults))))(
      'shows what the app stores in its reset handler (click: %s, [start, [stored, defaultValue]] %j)',
      async (click, [text, [stored, defaultValue]]) => {
        const { update } = await show({ mode: 'bind', text, field: { defaultValue }, onReset: { text: stored, click } });
        for (const typed of ['typed', 'typed again']) {
          await type(typed);
          await reset();
          expect([shown(), appText()]).toEqual([stored ?? '', stored ?? null]);
          await update();
          expect(shown()).toBe(stored ?? '');
        }
      },
    );

    it.each(cross(['stored', ''], defaults))(
      'shows a text the app stores again in its reset handler on the next update (%j, defaultValue %j)',
      async (stored, defaultValue) => {
        const { update } = await show({ mode: 'bind', text: 'first', field: { defaultValue }, onReset: { text: stored, click: true } });
        await reset();
        expect(shown()).toBe(stored);
        // The app holds this text already, so storing it changes nothing.
        await reset();
        expect([shown(), appText()]).toEqual([element === 'input' ? stored : defaultValue ?? '', stored]);
        await update();
        expect(shown()).toBe(stored);
      },
    );

    it.each(cross(cleared, defaults))(
      'keeps text typed right after a reset in which the app stored %j (defaultValue %j)',
      async (stored, defaultValue) => {
        await show({ mode: 'fixed', text: 'fixed', field: { defaultValue }, onReset: { text: stored, click: true } });
        form().reset();
        await type('newer');
        await new Promise((resolve) => { setTimeout(resolve, 0); });
        await settle();
        expect(shown()).toBe('newer');
      },
    );

    it.each(cross(['bind', 'value'] as const, defaults))('shows the text the app still holds on the update after a reset (%s, defaultValue %j)', async (mode, defaultValue) => {
      const { update } = await show({ mode, text: 'stored', field: { defaultValue } });
      await type('typed');
      await reset();
      // An Input's default is the value the app gives; a Textarea's is its defaultValue.
      expect(shown()).toBe(element === 'input' ? 'typed' : defaultValue ?? '');
      await update();
      expect([shown(), appText()]).toEqual(['typed', 'typed']);
    });

    it('shows a text the app gives later, and it is the app\'s from then on', async () => {
      const { set, update } = await show({ mode: 'bind', field: { defaultValue: 'start' } });
      await type('typed');
      await set('given');
      expect(shown()).toBe('given');
      // The same text again, now from the app.
      await set('typed');
      await reset();
      await update();
      expect(shown()).toBe('typed');
    });

    it('keeps a text the app never takes as long as before', async () => {
      const { update } = await show({ mode: 'fixed', text: 'fixed' });
      await type('typed');
      expect(shown()).toBe('typed');
      await update();
      expect([shown(), appText()]).toEqual([element === 'input' ? 'typed' : 'fixed', 'fixed']);
    });

    it.runIf(drawn).each(cross(['none', 'bind', 'value'] as const, defaults))(
      'keeps typed text in an element the app swaps in, until it is reset or cleared (%s, defaultValue %j)',
      async (mode, defaultValue) => {
        const { swap, set, update } = await show({ mode, field: { defaultValue } });
        await type('typed');
        await swap();
        expect(shown()).toBe('typed');
        await update();
        expect(shown()).toBe('typed');
        if (mode === 'none') {
          await reset();
          await swap();
          expect(shown()).toBe(defaultValue ?? '');
          return;
        }
        await set(undefined);
        expect(shown()).toBe('');
        await type('typed');
        await Promise.all([swap(), set(undefined)]);
        expect(shown()).toBe('');
      },
    );

    it.runIf(drawn).each(cross(['bind', 'value'] as const, cross(noValue, defaults)))(
      'stays empty in an element the app swaps in after it cleared the text, until a reset (%s, [cleared with, defaultValue] %j)',
      async (mode, [clearWith, defaultValue]) => {
        const { swap, set } = await show({ mode, text: 'stored', field: { defaultValue } });
        await set(clearWith);
        for (let round = 0; round < 2; round += 1) {
          await swap();
          expect(shown()).toBe('');
        }
        await reset();
        expect(shown()).toBe(defaultValue ?? '');
        await swap();
        expect(shown()).toBe(defaultValue ?? '');
      },
    );

    it.runIf(hydrated).each(cross(['none', 'bind', 'value'] as const, defaults))(
      'keeps text typed before the scripts loaded and tells the app once (%s without a value, defaultValue %j)',
      async (mode, defaultValue) => {
        const { update, report, swap } = await show({ mode, field: { defaultValue } }, 'early');
        expect(shown()).toBe('early');
        expect(report.mock.calls).toEqual([['early']]);
        expect(appText()).toBe(mode === 'none' ? null : 'early');
        await update();
        if (drawn) await swap();
        expect(shown()).toBe('early');
        await reset();
        await update();
        expect(shown()).toBe(defaultValue ?? '');
        expect(report).toHaveBeenCalledTimes(1);
      },
    );

    it.runIf(hydrated).each(cross(['bind', 'value'] as const, cross(['', 'stored'], cleared)))(
      'keeps early text over the value of the app, and the app can clear it (%s, [value, cleared with] %j)',
      async (mode, [text, clearWith]) => {
        const { set, report } = await show({ mode, text }, 'early');
        expect([shown(), appText(), report.mock.calls]).toEqual(['early', 'early', [['early']]]);
        await set(clearWith);
        expect(shown()).toBe('');
      },
    );

    it.each(cross(['bind', 'value'] as const, ['abcdef', undefined]))('writes nothing back while typing, so the caret and undo stay (%s, value %j)', async (mode, text) => {
      const { update } = await show({ mode, text, field: element === 'input' ? {} : { defaultValue: 'start' } });
      const watched = watchWrites(field());
      for (const [typed, caret] of [['abXcdef', 3], ['abXYcdef', 4]] as const) {
        await watched.type(typed, caret);
        await update();
        expect([appText(), field().selectionStart]).toEqual([typed, caret]);
      }
      expect(watched.writes).toEqual([]);
    });

    it.each(cross(['bind', 'value'] as const, noValue))('writes nothing when a person empties the field and the app takes the value away (%s, %j)', async (mode, clearWith) => {
      const { update } = await show({ mode, text: 'a', take: (text) => (text === '' ? clearWith : text) });
      const watched = watchWrites(field());
      for (const text of ['', 'b', '']) {
        await watched.type(text);
        await update();
        expect([shown(), appText()]).toEqual([text, text || null]);
      }
      expect(watched.writes).toEqual([]);
    });
  });

  it.each(cross([['number', '5', '15'], ['date', '2026-12-24', '2026-12-31']] as const, ['none', 'bind', 'value'] as const))(
    `the ${parts} input keeps, resets and never rewrites a typed %j (%s)`,
    async ([inputType, defaultValue, typed], mode) => {
      const props = { Control: roots.input, element: 'input', mode, field: { type: inputType, defaultValue } } as const;
      const app = render(TextValueHarness, { props }).component as unknown as App;
      await settle();
      const watched = watchWrites(field());
      // Half typed, the field reports '': a write would clear what is on screen.
      for (const text of ['', typed]) {
        await watched.type(text);
        app.update();
        await settle();
        expect(shown()).toBe(text);
      }
      expect(watched.writes).toEqual([]);
      await reset();
      expect(shown()).toBe(defaultValue);
    },
  );

  it.each(cross([['number', '5', '15'], ['date', '2026-12-24', '2026-12-31']] as const, noValue))(
    `the ${parts} input writes once when the app clears a typed %j with %j in its input handler`,
    async ([inputType, text, typed], clearWith) => {
      const props = { Control: roots.input, element: 'input', mode: 'bind', text, field: { type: inputType }, take: () => clearWith } as const;
      render(TextValueHarness, { props });
      await settle();
      const watched = watchWrites(field());
      await watched.type(typed);
      expect([shown(), appText(), watched.writes]).toEqual(['', null, ['']]);
    },
  );

  it.each([['number', '5'], ['date', '2026-12-24']] as const)(
    `the ${parts} input explicitly clears a partly typed %s when the app takes away its value`,
    async (inputType, text) => {
      const props = { Control: roots.input, element: 'input', mode: 'bind', text, field: { type: inputType } } as const;
      const app = render(TextValueHarness, { props }).component as unknown as App;
      await settle();
      // In a browser a partial entry can still be visible while the value getter reports an empty string.
      field().value = '';
      const watched = watchWrites(field());
      app.set(undefined);
      await settle();
      expect([shown(), appText(), watched.writes]).toEqual(['', null, ['']]);
    },
  );

  it(`the ${parts} input that becomes a checkbox does not send the text typed before`, async () => {
    const props = { Control: roots.input, element: 'input', mode: 'none', field: { defaultValue: 'start' } } as const;
    const { rerender } = render(TextValueHarness, { props });
    await settle();
    await type('typed');
    await rerender({ ...props, field: { defaultValue: 'start', type: 'checkbox' } });
    await settle();
    (field() as HTMLInputElement).checked = true;
    expect(new FormData(form()).get('field')).toBe('on');
  });
}
