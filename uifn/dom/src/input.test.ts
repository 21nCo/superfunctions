// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { createUIFnNativeFilePickerCapability } from './input';
import { acquireUIFnDomPlatform } from './platform';

it('ends a native pick through its signal, and does not start one that is already given up', async () => {
  const lease = acquireUIFnDomPlatform({ root: document });
  const input = document.createElement('input');
  input.type = 'file';
  const click = vi.spyOn(input, 'click').mockImplementation(() => undefined);
  const picker = createUIFnNativeFilePickerCapability(lease.platform, input);
  const abort = new AbortController();
  const open = picker.pick({ accept: '.txt', multiple: true, signal: abort.signal });
  const reason = new Error('given up');
  abort.abort(reason);
  await expect(open).rejects.toBe(reason);
  expect(click).toHaveBeenCalledTimes(1);

  await expect(picker.pick({ accept: '.png', multiple: false, signal: abort.signal })).rejects.toBe(reason);
  expect(click).toHaveBeenCalledTimes(1);
  expect(input).toMatchObject({ accept: '.txt', multiple: true });
  lease.release();
});
