import { describe, expect, it, vi } from 'vitest';
import { createManualRuntimeScheduler } from '../internal/runtime/scheduler';
import { createToastController, type ToastProps, type UIFnToastInput } from './toast';

const failed: UIFnToastInput = { id: 'failed', title: 'Could not save', politeness: 'assertive', duration: null };
const setup = (props: ToastProps = {}) => {
  const scheduler = createManualRuntimeScheduler();
  const onDismiss = vi.fn();
  const onAnnounce = vi.fn();
  const toast = createToastController({ duration: null, onDismiss, onAnnounce, ...props }, { scheduler, now: scheduler.now, scopeId: 'toast-controlled' });
  const visible = () => toast.state.visible.map((item) => item.id);
  const queued = () => toast.state.queued.map((item) => item.id);
  return { scheduler, onDismiss, onAnnounce, toast, visible, queued };
};

describe('toast-controlled: the toasts input after creation', () => {
  it('shows and announces a toast added to an empty list', () => {
    const { toast, visible, onAnnounce } = setup({ toasts: [] });
    toast.update({ toasts: [failed] });
    toast.update({ toasts: [{ ...failed }] });
    expect(visible()).toEqual(['failed']);
    expect(toast.parts.root.getProps('failed').role).toBe('alert');
    expect(onAnnounce.mock.calls).toEqual([['failed', 'assertive']]);
    expect(toast.state.announcements).toEqual([{ id: 'failed', politeness: 'assertive' }]);
    toast.destroy();
  });

  it('queues past the limit and promotes when the first toast is dismissed', () => {
    const { toast, visible, queued } = setup({ limit: 1, toasts: [{ id: 'a' }] });
    toast.update({ toasts: [{ id: 'a' }, { id: 'b' }] });
    expect([visible(), queued()]).toEqual([['a'], ['b']]);
    toast.actions.dismiss('a');
    expect([visible(), queued()]).toEqual([['b'], []]);
    toast.destroy();
  });

  it('patches a changed toast in place and dismisses a removed one as controlled', () => {
    const { toast, visible, onDismiss } = setup({ toasts: [{ id: 'a', title: 'Saving', description: 'Please wait' }] });
    const createdAt = toast.state.visible[0].createdAt;
    toast.update({ toasts: [{ id: 'a', title: 'Saved' }] });
    expect(toast.state.visible).toHaveLength(1);
    expect(toast.state.visible[0]).toMatchObject({ id: 'a', title: 'Saved', description: '', createdAt });
    toast.update({ toasts: [] });
    expect(visible()).toEqual([]);
    expect(onDismiss.mock.calls).toEqual([['a', 'controlled']]);
    toast.destroy();
  });

  it('changes nothing when toasts is not passed', () => {
    const { toast } = setup({ limit: 1, toasts: [{ id: 'a' }, { id: 'b' }] });
    const before = toast.getSnapshot();
    toast.update({});
    toast.update({ toasts: undefined });
    expect(toast.getSnapshot()).toBe(before);
    toast.destroy();
  });

  it('leaves toasts added through actions alone', () => {
    const { toast, visible } = setup({ toasts: [{ id: 'a' }] });
    toast.actions.add({ id: 'own' });
    toast.update({ toasts: [] });
    expect(visible()).toEqual(['own']);
    toast.destroy();
  });

  it('does not bring back a dismissed toast that is still listed', () => {
    const { toast, visible } = setup({ toasts: [{ id: 'a' }] });
    toast.actions.dismiss('a', 'close');
    toast.update({ toasts: [{ id: 'a' }, { id: 'b' }] });
    expect(visible()).toEqual(['b']);
    toast.destroy();
  });

  it('never shows a queued toast removed in the same update, and promotes a patched one as patched', () => {
    const { toast, visible, onAnnounce, onDismiss } = setup({ limit: 1, toasts: [{ id: 'a' }, { id: 'b' }, { id: 'c' }] });
    onAnnounce.mockClear();
    toast.update({ toasts: [{ id: 'c', politeness: 'assertive' }] });
    expect(visible()).toEqual(['c']);
    expect(onAnnounce.mock.calls).toEqual([['c', 'assertive']]);
    expect(onDismiss.mock.calls).toEqual([['a', 'controlled'], ['b', 'controlled']]);
    toast.destroy();
  });

  it('reports a queued toast that leaves the list once, as controlled', () => {
    const { toast, visible, queued, onDismiss } = setup({ limit: 1, toasts: [{ id: 'a' }, { id: 'b' }] });
    toast.update({ toasts: [{ id: 'a' }] });
    toast.update({ toasts: [{ id: 'a' }] });
    expect([visible(), queued()]).toEqual([['a'], []]);
    expect(onDismiss.mock.calls).toEqual([['b', 'controlled']]);
    expect(toast.state.callbackOrder).toEqual(['dismiss:b:controlled']);
    toast.destroy();
  });

  it('reports a queued toast once when onDismiss lists it again and then drops it', () => {
    const calls: string[] = [];
    const { toast, visible, queued } = setup({
      limit: 1,
      toasts: [{ id: 'a' }, { id: 'b' }],
      onDismiss: (id, reason) => {
        calls.push(`${id}:${reason}`);
        if (id !== 'a') return;
        toast.update({ toasts: [{ id: 'b' }] });
        toast.update({ toasts: [] });
      },
    });
    toast.update({ toasts: [] });
    expect(calls).toEqual(['a:controlled', 'b:controlled']);
    expect([visible(), queued()]).toEqual([[], []]);
    toast.destroy();
  });

  it('keeps the list order when onDismiss appends a toast during an update', () => {
    const { toast, visible, queued, onAnnounce } = setup({
      limit: 1,
      toasts: [{ id: 'a' }],
      onDismiss: () => toast.update({ toasts: [{ id: 'b' }, { id: 'c' }] }),
    });
    onAnnounce.mockClear();
    toast.update({ toasts: [{ id: 'b' }] });
    expect([visible(), queued()]).toEqual([['b'], ['c']]);
    expect(onAnnounce.mock.calls).toEqual([['b', 'polite']]);
    toast.destroy();
  });

  it('keeps every toast a subscriber lists while an earlier one is being queued', () => {
    const { toast, visible, queued } = setup({ limit: 1, toasts: [{ id: 'a' }] });
    const all = ['a', 'b', 'c', 'd'].map((id) => ({ id }));
    const stop = toast.subscribe(() => { if (toast.state.queued.length === 1) toast.update({ toasts: all }); });
    toast.update({ toasts: all.slice(0, 2) });
    stop();
    expect([visible(), queued()]).toEqual([['a'], ['b', 'c', 'd']]);
    toast.destroy();
  });

  it('gives a freed slot to the queue before a toast listed from onRemove', () => {
    const order: string[] = [];
    const { toast, visible, queued } = setup({
      limit: 1,
      toasts: [{ id: 'a' }, { id: 'b' }],
      onRemove: (id) => {
        order.push(`remove:${id}`);
        toast.update({ toasts: [{ id: 'b', politeness: 'assertive' }, { id: 'c' }] });
      },
      onAnnounce: (id, politeness) => order.push(`announce:${id}:${politeness}`),
    });
    order.length = 0;
    toast.update({ toasts: [{ id: 'b' }] });
    expect([visible(), queued()]).toEqual([['b'], ['c']]);
    expect(order).toEqual(['remove:a', 'announce:b:assertive']);
    toast.destroy();
  });

  it.each(['subscriber', 'onDismiss', 'onRemove', 'onAnnounce'] as const)('shows the newest list in order when %s passes it during an update', (source) => {
    let armed = false;
    const nested = () => {
      if (!armed) return;
      armed = false;
      toast.update({ toasts: ['b', 'c', 'd', 'e'].map((id) => ({ id })) });
    };
    const { toast, visible, queued } = setup({ limit: 1, toasts: [{ id: 'a' }, { id: 'b' }], ...(source === 'subscriber' ? {} : { [source]: nested }) });
    const stop = source === 'subscriber' ? toast.subscribe(nested) : undefined;
    armed = true;
    toast.update({ toasts: [{ id: 'b' }, { id: 'c' }] });
    stop?.();
    expect(armed).toBe(false);
    expect([visible(), queued()]).toEqual([['b'], ['c', 'd', 'e']]);
    toast.destroy();
  });

  it('keeps the newest content when a subscriber changes a toast the update has not reached', () => {
    const { toast } = setup({ toasts: [{ id: 'a', title: 'a1' }, { id: 'b', title: 'b1', description: 'old' }] });
    const stop = toast.subscribe(() => {
      if (toast.state.visible[0].title === 'a2') toast.update({ toasts: [{ id: 'a', title: 'a3' }, { id: 'b', title: 'b3', description: 'new' }] });
    });
    toast.update({ toasts: [{ id: 'a', title: 'a2' }, { id: 'b', title: 'b2', description: 'new' }] });
    stop();
    expect(toast.state.visible.map(({ title, description }) => [title, description])).toEqual([['a3', undefined], ['b3', 'new']]);
    toast.destroy();
  });

  it.each(['ignore', 'allow'] as const)('patches a removed toast that onDismiss lists again before its turn (%s)', (duplicatePolicy) => {
    const { toast, onAnnounce } = setup({
      duplicatePolicy,
      toasts: [{ id: 'a' }, { id: 'b', title: 'b1' }],
      onDismiss: () => toast.update({ toasts: [{ id: 'b', title: 'b2' }] }),
    });
    onAnnounce.mockClear();
    toast.update({ toasts: [] });
    expect(toast.state.visible.map(({ id, title }) => [id, title])).toEqual([['b', 'b2']]);
    expect(onAnnounce).not.toHaveBeenCalled();
    toast.destroy();
  });

  it('adds a removed toast again when onDismiss dismisses it and then lists it', () => {
    const { toast, visible } = setup({
      toasts: [{ id: 'a' }, { id: 'b' }],
      onDismiss: (id) => {
        if (id !== 'a') return;
        toast.actions.dismiss('b');
        toast.update({ toasts: [{ id: 'b' }] });
      },
    });
    toast.update({ toasts: [] });
    expect(visible()).toEqual(['b']);
    toast.destroy();
  });

  it.each([
    ['added', [{ id: 'b', duration: 100 }], 3],
    ['promoted', [{ id: 'a' }, { id: 'b', duration: 100 }], 1],
  ] as const)('uses the duration onAnnounce lists for a toast being %s', (_case, toasts, limit) => {
    const { toast, visible, onDismiss, scheduler } = setup({
      limit,
      toasts: [{ id: 'a' }],
      onAnnounce: (id) => { if (id === 'b') toast.update({ toasts: [{ id: 'b', duration: null }] }); },
    });
    toast.update({ toasts });
    if (limit === 1) toast.actions.dismiss('a');
    scheduler.advanceBy(1000);
    expect(visible()).toEqual(['b']);
    expect(onDismiss.mock.calls.filter(([id]) => id === 'b')).toEqual([]);
    toast.destroy();
  });

  it('announces a queued toast as the list has it when a subscriber frees the slot', () => {
    const { toast, visible, onAnnounce } = setup({ limit: 1, toasts: [{ id: 'a', title: 'Saving' }, { id: 'b', politeness: 'polite' }] });
    onAnnounce.mockClear();
    const stop = toast.subscribe(() => { if (toast.state.visible[0]?.title === 'Saved') toast.actions.dismiss('a'); });
    toast.update({ toasts: [{ id: 'a', title: 'Saved' }, { id: 'b', politeness: 'assertive' }] });
    stop();
    expect(visible()).toEqual(['b']);
    expect(toast.parts.root.getProps('b').role).toBe('alert');
    expect(onAnnounce.mock.calls).toEqual([['b', 'assertive']]);
    toast.destroy();
  });

  it('ignores the fields an app keeps on a list entry for itself', () => {
    const { toast, visible, queued } = setup({ limit: 1, toasts: [] });
    const entry = (id: string, title: string, status: string) => ({ ...failed, id, title, status, createdAt: -1, swipeOffset: 9, onUndo: () => undefined });
    toast.update({ toasts: [entry('a', 'Saving', 'loading'), entry('b', 'Waiting', 'loading')] });
    toast.update({ toasts: [entry('a', 'Saved', 'success'), entry('b', 'Sent', 'success')] });
    expect([visible(), queued()]).toEqual([['a'], ['b']]);
    expect(toast.parts.root.getProps('a').role).toBe('alert');
    expect(toast.state.visible[0]).toMatchObject({ title: 'Saved', status: 'visible', createdAt: 0, swipeOffset: 0 });
    expect(toast.state.queued[0]).toEqual({ ...failed, id: 'b', title: 'Sent' });
    toast.destroy();
  });

  it('times out a listed toast, and an unchanged list does not restart its timer', () => {
    const { toast, visible, onDismiss, scheduler } = setup({ duration: 100, toasts: [] });
    toast.update({ toasts: [{ id: 'a' }] });
    scheduler.advanceBy(60);
    toast.update({ toasts: [{ id: 'a' }] });
    scheduler.advanceBy(40);
    expect(visible()).toEqual([]);
    expect(onDismiss.mock.calls).toEqual([['a', 'timeout']]);
    toast.destroy();
  });

  it('reports one dismissal when onDismiss passes the shorter list straight back', () => {
    const calls: string[] = [];
    const { toast, visible } = setup({
      limit: 1,
      toasts: [{ id: 'a' }, { id: 'b' }],
      onDismiss: (id, reason) => {
        calls.push(`${id}:${reason}`);
        toast.update({ toasts: [{ id: 'b' }] });
      },
    });
    toast.actions.dismiss('a', 'close');
    expect(calls).toEqual(['a:close']);
    expect(visible()).toEqual(['b']);
    toast.destroy();
  });

  it('follows the newest list when onDismiss passes one during an update', () => {
    const { toast, visible } = setup({
      toasts: [{ id: 'a' }],
      onDismiss: () => toast.update({ toasts: [{ id: 'c' }] }),
    });
    toast.update({ toasts: [{ id: 'b' }] });
    expect(visible()).toEqual(['c']);
    toast.destroy();
  });

  it('sees a change made by mutating the list it was given', () => {
    const toasts = [{ id: 'a', title: 'Saving' }];
    const { toast, visible } = setup({ toasts });
    toasts[0].title = 'Saved';
    toasts.push({ id: 'b', title: 'Sent' });
    toast.update({ toasts });
    expect(visible()).toEqual(['a', 'b']);
    expect(toast.state.visible[0].title).toBe('Saved');
    toast.destroy();
  });

  it('announces a toast added again after its id leaves the list, without repeating on patch or resubmit', () => {
    const { toast, visible, onAnnounce } = setup({ toasts: [] });
    const saveError: UIFnToastInput = { id: 'save-error', title: 'Could not save', politeness: 'assertive', duration: null };
    toast.update({ toasts: [saveError] });
    toast.update({ toasts: [] });
    toast.update({ toasts: [{ ...saveError, title: 'Retry failed' }] });
    toast.update({ toasts: [{ ...saveError, title: 'Retry failed' }] });
    toast.update({ toasts: [{ ...saveError, title: 'Still failing', politeness: 'polite' }] });
    expect(visible()).toEqual(['save-error']);
    expect(onAnnounce.mock.calls).toEqual([['save-error', 'assertive'], ['save-error', 'assertive']]);
    expect(toast.state.announcements).toEqual([
      { id: 'save-error', politeness: 'assertive' },
      { id: 'save-error', politeness: 'assertive' },
    ]);
    toast.destroy();
  });

  it('announces a reused id once it is promoted from the queue or re-added from onRemove', () => {
    const { toast, visible, queued, onAnnounce } = setup({ limit: 1, toasts: [{ id: 'save-error', politeness: 'polite' }] });
    toast.update({ toasts: [{ id: 'other' }] });
    toast.update({ toasts: [{ id: 'other' }, { id: 'save-error', politeness: 'assertive' }] });
    expect([visible(), queued()]).toEqual([['other'], ['save-error']]);
    expect(onAnnounce.mock.calls).toEqual([['save-error', 'polite'], ['other', 'polite']]);
    toast.update({ toasts: [{ id: 'save-error', politeness: 'assertive' }] });
    expect(visible()).toEqual(['save-error']);
    expect(onAnnounce.mock.calls).toEqual([['save-error', 'polite'], ['other', 'polite'], ['save-error', 'assertive']]);
    toast.destroy();

    let readded = false;
    const removed = setup({
      toasts: [{ id: 'retry', politeness: 'polite' }],
      onRemove: (id) => {
        if (id !== 'retry' || readded) return;
        readded = true;
        removed.toast.actions.add({ id: 'retry', politeness: 'assertive' });
      },
    });
    removed.toast.update({ toasts: [] });
    expect(removed.visible()).toEqual(['retry']);
    expect(removed.onAnnounce.mock.calls).toEqual([['retry', 'polite'], ['retry', 'assertive']]);
    removed.toast.destroy();
  });

  it('keeps the running deadline when a list patch leaves the duration as it is', () => {
    const { scheduler, toast, visible, onDismiss } = setup({ duration: 100, toasts: [{ id: 'a', title: 'Saving' }] });
    scheduler.advanceBy(40);
    toast.update({ toasts: [{ id: 'a', title: 'Still saving', description: 'Almost there' }] });
    scheduler.advanceBy(40);
    toast.update({ toasts: [{ id: 'a', title: 'Saved', politeness: 'assertive', duration: 100 }] });
    expect(toast.state.visible[0]).toMatchObject({ title: 'Saved', description: '', politeness: 'assertive' });
    scheduler.advanceBy(19);
    expect(visible()).toEqual(['a']);
    scheduler.advanceBy(1);
    expect(visible()).toEqual([]);
    expect(onDismiss.mock.calls).toEqual([['a', 'timeout']]);
    toast.destroy();
  });

  it('starts the timer again for a new duration, and for any direct update', () => {
    const { scheduler, toast, visible } = setup({ toasts: [{ id: 'a', duration: 100 }, { id: 'b', duration: 100 }] });
    scheduler.advanceBy(80);
    toast.update({ toasts: [{ id: 'a', duration: 50 }, { id: 'b', duration: 100 }] });
    toast.actions.update('b', { title: 'Saved' });
    scheduler.advanceBy(49);
    expect(visible()).toEqual(['a', 'b']);
    scheduler.advanceBy(1);
    expect(visible()).toEqual(['b']);
    scheduler.advanceBy(50);
    expect(visible()).toEqual([]);
    toast.destroy();
  });

  it('keeps a paused toast paused, with the time it had left, when the list patches it', () => {
    const { scheduler, toast, visible } = setup({ toasts: [{ id: 'a', title: 'Saving', duration: 100 }] });
    scheduler.advanceBy(80);
    toast.actions.pause('hover');
    toast.update({ toasts: [{ id: 'a', title: 'Saved', duration: 100 }] });
    expect(toast.state.visible[0]).toMatchObject({ title: 'Saved', status: 'paused', remaining: 20 });
    scheduler.advanceBy(200);
    expect(visible()).toEqual(['a']);
    toast.actions.resume('hover');
    scheduler.advanceBy(19);
    expect(visible()).toEqual(['a']);
    scheduler.advanceBy(1);
    expect(visible()).toEqual([]);
    toast.destroy();
  });

  it('starts no timer when onAnnounce destroys the controller', () => {
    const scheduler = createManualRuntimeScheduler();
    const setTimeout = vi.spyOn(scheduler, 'setTimeout');
    const toast = createToastController(
      { toasts: [], onAnnounce: () => toast.destroy() },
      { scheduler, now: scheduler.now, scopeId: 'toast-controlled' },
    );
    toast.update({ toasts: [{ id: 'a', duration: 100 }] });
    expect(setTimeout).not.toHaveBeenCalled();
  });

  it('leaves a toast added through actions alone when a listed duplicate of it leaves the list', () => {
    const { toast, visible, queued, onDismiss } = setup({ limit: 1, toasts: [] });
    toast.actions.add({ id: 'shown' });
    toast.actions.add({ id: 'waiting' });
    toast.update({ toasts: [{ id: 'shown' }, { id: 'waiting' }] });
    toast.update({ toasts: [] });
    expect([visible(), queued()]).toEqual([['shown'], ['waiting']]);
    expect(onDismiss).not.toHaveBeenCalled();
    toast.actions.dismiss('shown');
    toast.update({ toasts: [{ id: 'shown' }] });
    toast.update({ toasts: [] });
    expect([visible(), queued()]).toEqual([['waiting'], []]);
    expect(onDismiss.mock.calls).toEqual([['shown', 'programmatic'], ['shown', 'controlled']]);
    toast.destroy();
  });
});
