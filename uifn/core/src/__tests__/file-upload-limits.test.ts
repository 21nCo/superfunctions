import { describe, expect, it } from 'vitest';
import { createFileUploadController, type FileUploadProps, type UIFnFileDescriptor } from '../primitives';

const file = (name: string, size: number, type = 'text/plain'): UIFnFileDescriptor => ({ name, size, type });

function upload(props: FileUploadProps = {}) {
  const rejected: string[] = [];
  const changes: (readonly UIFnFileDescriptor[])[] = [];
  const controller = createFileUploadController({
    ...props,
    onReject: (code) => rejected.push(code),
    onFilesChange: (files) => changes.push(files),
  }, { scopeId: 'test-file-upload' });
  return { controller, rejected, changes };
}

describe('FileUpload selection limits', () => {
  it('keeps one file by default and rejects a larger selection as a whole', () => {
    const { controller, rejected } = upload();
    expect(controller.state.multiple).toBe(false);

    controller.actions.selectFiles([file('one.txt', 1)]);
    expect(controller.state).toMatchObject({ status: 'accepted', fileCount: 1 });

    controller.actions.selectFiles([file('two.txt', 1), file('three.txt', 1)]);
    expect(controller.state).toMatchObject({ status: 'rejected', fileCount: 1 });
    expect(controller.actions.getFiles().map((entry) => entry.name)).toEqual(['one.txt']);
    expect(rejected).toEqual(['count']);

    // maxFiles only applies with multiple selection; single selection stays at one file.
    controller.update({ maxFiles: 5 });
    controller.actions.selectFiles([file('four.txt', 1), file('five.txt', 1)]);
    expect(rejected).toEqual(['count', 'count']);
    controller.destroy();
  });

  it('keeps every file of any size with multiple selection and no limits', () => {
    const { controller, rejected, changes } = upload({ multiple: true });
    const many = Array.from({ length: 250 }, (_, index) => file(`file-${index}.txt`, 1));
    controller.actions.selectFiles(many);
    expect(controller.state).toMatchObject({ status: 'accepted', fileCount: 250 });
    expect(controller.actions.getFiles()).toEqual(many);

    const huge = [file('huge.bin', Number.MAX_SAFE_INTEGER, 'application/octet-stream'), file('empty.txt', 0)];
    controller.actions.selectFiles(huge);
    expect(controller.state).toMatchObject({ status: 'accepted', fileCount: 2, totalBytes: Number.MAX_SAFE_INTEGER });
    expect(controller.actions.getFiles()).toEqual(huge);
    expect(rejected).toEqual([]);
    expect(changes).toEqual([many, huge]);
    controller.destroy();
  });

  it('rejects the extra and oversized files when maxFiles and maxSize are set', () => {
    const { controller, rejected } = upload({ multiple: true, maxFiles: 2, maxSize: 100 });

    controller.actions.selectFiles([file('a.txt', 10), file('b.txt', 10), file('c.txt', 10)]);
    expect(controller.state).toMatchObject({ status: 'rejected', fileCount: 0 });

    controller.actions.selectFiles([file('a.txt', 100), file('big.txt', 101)]);
    expect(controller.state).toMatchObject({ status: 'rejected', fileCount: 0 });
    expect(rejected).toEqual(['count', 'size']);

    controller.actions.selectFiles([file('a.txt', 100), file('b.txt', 100)]);
    expect(controller.state).toMatchObject({ status: 'accepted', fileCount: 2, totalBytes: 200 });
    controller.destroy();
  });

  it('filters by the descriptor name and MIME text only', () => {
    const { controller, rejected } = upload({ accept: '.png,image/jpeg' });

    // A renamed file passes on its name; nothing reads the file contents.
    controller.actions.selectFiles([file('not-really-an-image.png', 5, 'application/x-msdownload')]);
    expect(controller.state).toMatchObject({ status: 'accepted', fileCount: 1 });

    // A reported MIME type passes whatever the name says.
    controller.actions.selectFiles([file('script.exe', 5, 'image/jpeg')]);
    expect(controller.state).toMatchObject({ status: 'accepted', fileCount: 1 });

    controller.actions.selectFiles([file('notes.txt', 5, 'text/plain')]);
    expect(controller.state.status).toBe('rejected');
    expect(rejected).toEqual(['type']);
    controller.destroy();
  });
});
