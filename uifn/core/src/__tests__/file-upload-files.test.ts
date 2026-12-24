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
