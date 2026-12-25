import { describe, expect, it, vi } from 'vitest';
import { createFileUploadController, type FileUploadProps, type UIFnFileDescriptor } from '../primitives/file-upload';

const file = (name: string, size = 10, type = 'image/png'): UIFnFileDescriptor => ({ name, size, type });

const create = (props: FileUploadProps) => createFileUploadController(props, { scopeId: 'test-file-upload' });

describe('FileUpload shows the files the app passes to update()', () => {
  it('replaces and clears the shown files without calling onFilesChange', () => {
    const onFilesChange = vi.fn();
    const controller = create({ multiple: true, onFilesChange });
    const files = [file('a.png'), file('b.png')];
    controller.update({ files });
    expect(controller.actions.getFiles()).toEqual(files);
    expect(controller.getState()).toMatchObject({ status: 'accepted', fileCount: 2 });
    controller.update({ files: [] });
    expect(controller.getState()).toMatchObject({ status: 'idle', fileCount: 0 });
    controller.update({ files });
    controller.update({ files: undefined });
    expect(controller.getState().fileCount).toBe(0);
    expect(onFilesChange).not.toHaveBeenCalled();
  });

  it('starts with the files it is given', () => {
    const files = [file('a.png')];
    expect(create({ files }).getState()).toMatchObject({ status: 'accepted', fileCount: 1, valid: true });
    const refused = create({ files, accept: '.pdf' });
    expect(refused.getState()).toMatchObject({ status: 'rejected', fileCount: 0, lastErrorCode: 'UIFN_FILE_REJECTED' });
  });

  it('keeps a selection when an update passes the same files or none', () => {
    const controller = create({});
    controller.actions.selectFiles([file('a.png')]);
    controller.update({ files: undefined, required: true });
    controller.update({ files: controller.actions.getFiles() });
    expect(controller.getState()).toMatchObject({ status: 'accepted', fileCount: 1 });
  });

  // Files over a limit are refused as a selection of them would be: the earlier files stay and the app is told.
  it.each([
    ['count', { files: [file('a.png'), file('b.png')] }],
    ['type', { files: [file('a.pdf', 10, 'application/pdf')], accept: 'image/*' }],
    ['size', { files: [file('big.png', 101)], maxSize: 100 }],
  ] as const)('refuses files over the %s limit and says so', (code, next) => {
    const onReject = vi.fn();
    const onFilesChange = vi.fn();
    const controller = create({ files: [file('kept.png')], onReject, onFilesChange });
    controller.update(next);
    expect(controller.actions.getFiles().map(({ name }) => name)).toEqual(['kept.png']);
    expect(controller.getState()).toMatchObject({ status: 'rejected', rejectedCount: 1, lastErrorCode: 'UIFN_FILE_REJECTED' });
    expect(onReject.mock.calls).toEqual([[code]]);
    controller.update(next);
    expect(onReject).toHaveBeenCalledTimes(1);
    expect(onFilesChange).not.toHaveBeenCalled();
  });
});

describe('FileUpload openPicker', () => {
  const cancelled = () => new DOMException('cancelled', 'AbortError');

  it.each([
    ['nothing chosen', () => create({})],
    ['a file chosen', () => create({ files: [file('a.png')] })],
    ['a refused file', () => { const controller = create({ accept: '.pdf' }); controller.actions.selectFiles([file('a.png')]); return controller; }],
  ])('puts back the exact earlier state when the person cancels (%s)', async (_name, start) => {
    const controller = start();
    const onFilesChange = vi.fn();
    const onReject = vi.fn();
    controller.update({ onFilesChange, onReject, capability: { pick: () => Promise.reject(cancelled()) } });
    const before = controller.getState();
    const opened = controller.actions.openPicker();
    expect(controller.getState().status).toBe('picking');
    await expect(opened).resolves.toBeUndefined();
    expect(controller.getState()).toEqual(before);
    expect(onFilesChange).not.toHaveBeenCalled();
    expect(onReject).not.toHaveBeenCalled();
  });

  it('puts back an earlier error, and keeps every other failure an error', async () => {
    const pick = vi.fn<() => Promise<readonly UIFnFileDescriptor[]>>();
    const controller = create({ capability: { pick } });
    pick.mockRejectedValueOnce(new DOMException('denied', 'NotAllowedError'));
    await expect(controller.actions.openPicker()).rejects.toMatchObject({ code: 'UIFN_FILE_REJECTED' });
    const failed = controller.getState();
    expect(failed).toMatchObject({ status: 'error', lastErrorCode: 'UIFN_FILE_REJECTED' });
    pick.mockRejectedValueOnce(cancelled());
    await controller.actions.openPicker();
    expect(controller.getState()).toEqual(failed);
  });

  it('leaves a second picker open when the first one is given up for it', async () => {
    const rejects: ((reason: unknown) => void)[] = [];
    const controller = create({ capability: { pick: () => new Promise((_resolve, reject) => { rejects.push(reject); }) } });
    const first = controller.actions.openPicker();
    const second = controller.actions.openPicker();
    rejects[0]!(cancelled());
    await first;
    expect(controller.getState().status).toBe('picking');
    rejects[1]!(cancelled());
    await second;
    expect(controller.getState().status).toBe('idle');
  });

  it('ignores the late result of a picker another one took over from', async () => {
    const picks: { resolve(files: UIFnFileDescriptor[]): void; reject(reason: unknown): void }[] = [];
    const onFilesChange = vi.fn();
    const controller = create({ onFilesChange, capability: { pick: () => new Promise((resolve, reject) => { picks.push({ resolve, reject }); }) } });
    const [chosen, failed, latest] = [0, 1, 2].map(() => controller.actions.openPicker());
    picks[2]!.resolve([file('latest.png')]);
    await latest;
    picks[0]!.resolve([file('late.png')]);
    await chosen;
    picks[1]!.reject(new Error('late'));
    await expect(failed).rejects.toMatchObject({ code: 'UIFN_FILE_REJECTED' });
    expect(controller.actions.getFiles()).toEqual([file('latest.png')]);
    expect(controller.getState()).toMatchObject({ status: 'accepted', lastErrorCode: null });
    expect(onFilesChange).toHaveBeenCalledTimes(1);
  });

  it('keeps files the app set while the picker was open', async () => {
    let cancel = () => undefined as void;
    const controller = create({ capability: { pick: () => new Promise((_resolve, reject) => { cancel = () => reject(cancelled()); }) } });
    const opened = controller.actions.openPicker();
    controller.update({ files: [file('a.png')] });
    cancel();
    await opened;
    expect(controller.getState()).toMatchObject({ status: 'accepted', fileCount: 1 });
  });
});

it('FileUpload tells its subscribers about other files of the same count and size', () => {
  const controller = create({ files: [file('a.png')] });
  const seen: string[] = [];
  controller.subscribe(() => { seen.push(controller.actions.getFiles()[0]!.name); }, { emitInitial: false });
  controller.update({ files: [file('b.png')] });
  controller.actions.selectFiles([file('c.png')]);
  expect(seen).toEqual(['b.png', 'c.png']);
});

// A native File cannot be copied into the change's metadata, which used to stop the change from reaching anybody.
it('FileUpload tells its subscribers about chosen and refused native files', () => {
  const native = new File(['x'], 'a.png');
  const controller = create({ accept: '.png' });
  const seen: [string, unknown][] = [];
  controller.subscribe((state, meta) => { seen.push([state.status, meta.requestedValue]); }, { emitInitial: false });
  controller.actions.selectFiles([{ ...file('a.png'), native }]);
  controller.actions.selectFiles([{ ...file('b.pdf'), native }]);
  expect(seen).toEqual([['accepted', [file('a.png')]], ['rejected', [file('b.pdf')]]]);
  expect(controller.actions.getFiles()[0]!.native).toBe(native);
});
