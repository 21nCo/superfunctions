// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { createFileUploadController } from '@uifn/core/primitives/file-upload';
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

it('lets a cancelled pick end as cancelled, with the earlier file and no error', async () => {
  const lease = acquireUIFnDomPlatform({ root: document });
  const input = document.createElement('input');
  input.type = 'file';
  vi.spyOn(input, 'click').mockImplementation(() => undefined);
  const controller = createFileUploadController({ capability: createUIFnNativeFilePickerCapability(lease.platform, input) }, { scopeId: 'cancelled-pick' });
  controller.actions.selectFiles([{ name: 'a.txt', size: 1, type: 'text/plain' }]);
  const before = controller.getState();
  const opened = controller.actions.openPicker();
  expect(controller.getState().status).toBe('picking');
  input.dispatchEvent(new Event('cancel'));
  await expect(opened).resolves.toBeUndefined();
  expect(controller.getState()).toEqual(before);
  controller.destroy();
  lease.release();
});
