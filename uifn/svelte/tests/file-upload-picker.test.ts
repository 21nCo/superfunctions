import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { mount as mountComponent, unmount as unmountComponent } from 'svelte';
import AccordionHarness from './fixtures/AccordionHarness.svelte';
import FileUploadPickerHarness from './fixtures/FileUploadPickerHarness.svelte';
import { settle } from './typing-support';

const byId = <T extends HTMLElement = HTMLElement>(id: string) => screen.getByTestId<T>(id);
const input = () => byId<HTMLInputElement>('input');
const app = () => JSON.parse(byId('app').textContent ?? '[]') as string[];
const names = (list: ArrayLike<File> | null | undefined) => Array.from(list ?? [], ({ name }) => name);
const sent = () => names(new FormData(byId<HTMLFormElement>('form')).getAll('attachment').filter((entry) => (entry as File).name !== '') as File[]);
const file = (name: string, type = 'text/plain') => new File(['x'], name, { type });

/** jsdom has no DataTransfer and only takes a FileList; this is enough of both to hold files in an input. */
function fileList(files: File[]): FileList {
  const list = document.createElement('input');
  list.type = 'file';
  const impl = Object.getOwnPropertySymbols(list.files!).map((key) => (list.files as any)[key])[0];
  files.forEach((entry) => impl.push((entry as any)[Object.getOwnPropertySymbols(entry)[0]!]));
  return list.files!;
}
class TestDataTransfer {
  private readonly held: File[] = [];
  readonly items = { add: (entry: File) => { this.held.push(entry); } };
  get files() { return fileList(this.held); }
}

let opened: number;
beforeEach(() => {
  opened = 0;
  vi.stubGlobal('DataTransfer', TestDataTransfer);
  // Stands for the device's picker: opened by a click on the input, whatever way the click came.
  document.addEventListener('click', countOpen, true);
});
afterEach(() => {
  document.removeEventListener('click', countOpen, true);
  cleanup();
  vi.unstubAllGlobals();
});
function countOpen(event: Event) {
  if ((event.target as HTMLElement).matches('input[type=file]')) opened += 1;
}

/** What the browser does when the person chooses files, or closes the picker. A same choice fires no change event. */
async function choose(...files: File[]) {
  const same = files.length === input().files!.length && files.every((entry, index) => entry === input().files![index]);
  input().files = fileList(files);
  input().dispatchEvent(new Event(same ? 'cancel' : 'change', { bubbles: true }));
  await settle();
}
async function cancel() {
  input().dispatchEvent(new Event('cancel', { bubbles: true }));
  await settle();
}

async function mount(props: Record<string, unknown> = {}) {
  const onFiles = vi.fn();
  const view = render(FileUploadPickerHarness, { props: { onFiles, ...props } });
  await settle();
  return { ...view, onFiles, reported: () => onFiles.mock.calls.map(([files]) => names(files)) };
}

describe('the FileUpload trigger', () => {
  it.each([
    ['a click', () => userEvent.click(byId('trigger'))],
    ['Enter', () => { byId('trigger').focus(); return userEvent.keyboard('{Enter}'); }],
    ['Space', () => { byId('trigger').focus(); return userEvent.keyboard(' '); }],
  ])('opens the picker with %s and reports the choice once', async (_way, open) => {
    const { reported } = await mount();
    await open();
    expect(opened).toBe(1);
    expect(byId('status').dataset.state).toBe('picking');
    await choose(file('a.txt'));
    expect(reported()).toEqual([['a.txt']]);
    expect(app()).toEqual(['a.txt']);
    expect(sent()).toEqual(['a.txt']);
    expect(byId('status').dataset.state).toBe('accepted');
  });

  it('keeps the earlier choice and reports nothing when the picker is cancelled', async () => {
    const { reported } = await mount();
    await userEvent.click(byId('trigger'));
    await choose(file('a.txt'));
    await userEvent.click(byId('trigger'));
    await cancel();
    expect(reported()).toEqual([['a.txt']]);
    expect([app(), sent(), names(input().files)]).toEqual([['a.txt'], ['a.txt'], ['a.txt']]);
    expect(byId('status').dataset.state).toBe('accepted');
    await userEvent.click(byId('trigger'));
    await choose(file('b.txt'));
    expect(reported()).toEqual([['a.txt'], ['b.txt']]);
  });

  // jsdom sends no formdata event, so the test sends the one a browser sends as it collects the form.
  const collected = () => {
    const form = byId<HTMLFormElement>('form');
    const formData = new FormData(form);
    formData.append('attachment', 'other');
    form.dispatchEvent(Object.assign(new Event('formdata', { bubbles: true }), { formData }));
    return formData.getAll('attachment').map((entry) => (entry instanceof File ? entry.name : entry));
  };

  it('keeps sending the file on screen when the picker neither opens nor reports a cancel', async () => {
    await mount();
    await userEvent.click(byId('trigger'));
    expect(collected()).toEqual(['', 'other']);
    await choose(file('a.txt'));
    await userEvent.click(byId('trigger'));
    expect([app(), collected()]).toEqual([['a.txt'], ['a.txt', 'other']]);
    byId('replace').click();
    await settle();
    expect([app(), collected()]).toEqual([['replaced.txt'], ['replaced.txt', 'other']]);
    await choose(file('b.txt'));
    expect([app(), collected()]).toEqual([['b.txt'], ['b.txt', 'other']]);
  });

  it('sends nothing while it is disabled, also when another file field has its name', async () => {
    const { rerender } = await mount();
    const before = Object.assign(document.createElement('input'), { type: 'file', name: 'attachment' });
    byId<HTMLFormElement>('form').prepend(before);
    await choose(file('a.txt'));
    await userEvent.click(byId('trigger'));
    await rerender({ disabledSet: true });
    expect(collected()).toEqual(['', 'other']);
  });

  it('uses the picker the app passes, and the device again when the app takes it away', async () => {
    const pick = vi.fn().mockResolvedValue([{ name: 'cloud.txt', size: 1, type: 'text/plain', native: file('cloud.txt') }]);
    const { reported, rerender, onFiles } = await mount({ capability: { pick }, accept: '.txt' });
    await userEvent.click(byId('trigger'));
    await settle();
    expect(opened).toBe(0);
    expect(pick).toHaveBeenCalledWith({ accept: '.txt', multiple: false });
    expect(reported()).toEqual([['cloud.txt']]);
    expect(sent()).toEqual(['cloud.txt']);
    await rerender({ onFiles, accept: '.txt', capability: undefined });
    await settle();
    await userEvent.click(byId('trigger'));
    expect(opened).toBe(1);
  });

  it('does nothing while disabled, also through a fieldset', async () => {
    const { rerender } = await mount({ disabled: true });
    byId('trigger').click();
    expect(input().disabled).toBe(true);
    await rerender({ disabled: false, disabledSet: true });
    await settle();
    byId('trigger').click();
    expect(opened).toBe(0);
  });
});

describe('the FileUpload input', () => {
  it('takes the settings of the root', async () => {
    await mount({ accept: 'image/*', multiple: true, required: true });
    expect(input()).toMatchObject({ accept: 'image/*', multiple: true, required: true, name: 'attachment', disabled: false });
  });

  it('reports a change it gets itself, and the same file again when it is chosen twice', async () => {
    const { reported } = await mount();
    const same = file('a.txt');
    for (let index = 0; index < 2; index += 1) {
      input().click();
      await choose(same);
    }
    expect(reported()).toEqual([['a.txt'], ['a.txt']]);
    expect(sent()).toEqual(['a.txt']);
  });

  it('sends the file the app replaces another of the same size with', async () => {
    const shown = (name: string) => [{ name, size: 1, type: 'text/plain', native: file(name) }];
    const { reported } = await mount({ files: shown('a.txt') });
    expect(sent()).toEqual(['a.txt']);
    byId('replace').click();
    await settle();
    expect([app(), sent(), reported()]).toEqual([['replaced.txt'], ['replaced.txt'], []]);
  });

  it('is cleared, once, by a reset of the form it names', async () => {
    const { reported } = await mount({ inputForm: 'other' });
    await choose(file('a.txt'));
    byId<HTMLFormElement>('form').reset();
    await settle();
    expect(app()).toEqual(['a.txt']);
    byId<HTMLFormElement>('other-form').reset();
    await settle();
    expect([app(), names(input().files)]).toEqual([[], []]);
    expect(reported()).toEqual([['a.txt'], []]);
  });

  it('is cleared once by the form around it when it names a missing one', async () => {
    const { reported } = await mount({ inputForm: 'missing' });
    await choose(file('a.txt'));
    byId<HTMLFormElement>('form').reset();
    await settle();
    expect(reported()).toEqual([['a.txt'], []]);
  });

  it.each(['stops the reset event', 'is in a shadow root'])('is cleared once when its form %s', async (where) => {
    const host = document.body.appendChild(document.createElement('div'));
    const target = where === 'is in a shadow root' ? host.attachShadow({ mode: 'open' }) : host;
    const onFiles = vi.fn();
    const view = mountComponent(FileUploadPickerHarness, { target, props: { onFiles } });
    await settle();
    const form = target.querySelector<HTMLFormElement>('[data-testid=form]')!;
    form.addEventListener('reset', (event) => event.stopPropagation());
    const node = target.querySelector<HTMLInputElement>('input')!;
    node.files = fileList([file('a.txt')]);
    node.dispatchEvent(new Event('change', { bubbles: true }));
    await settle();
    form.reset();
    await settle();
    expect(onFiles.mock.calls.map(([files]) => names(files))).toEqual([['a.txt'], []]);
    await unmountComponent(view);
    host.remove();
  });

  it('keeps the choice when the app prevents the click that would open the picker', async () => {
    let prevented = false;
    const { reported } = await mount({ onInputClick: (event: Event) => { if (prevented) event.preventDefault(); } });
    await choose(file('a.txt'));
    prevented = true;
    for (const open of [() => input().click(), () => byId('trigger').click()]) {
      open();
      await new Promise((resolve) => { setTimeout(resolve); });
      await settle();
      expect([app(), sent(), byId('status').dataset.state]).toEqual([['a.txt'], ['a.txt'], 'accepted']);
    }
    prevented = false;
    await userEvent.click(byId('trigger'));
    await choose(file('b.txt'));
    expect(reported()).toEqual([['a.txt'], ['b.txt']]);
  });

  it('opens once from a trigger inside a dropzone', async () => {
    await mount({ dropzone: true });
    await userEvent.click(byId('trigger'));
    expect(opened).toBe(1);
    await cancel();
    await userEvent.click(byId('dropzone'));
    expect(opened).toBe(2);
  });

  it('sends a file that comes from another window', async () => {
    // Its File is another class; only the name of its kind is the same.
    const foreign = file('a.txt');
    vi.stubGlobal('File', class File {});
    const shown = [{ name: 'a.txt', size: 1, type: 'text/plain', native: foreign }];
    await mount({ files: shown });
    expect(names(input().files)).toEqual(['a.txt']);
  });

  it('leaves no listener behind when it goes while the picker is open', async () => {
    const { unmount } = await mount();
    // Another component keeps the document's shared platform alive.
    render(AccordionHarness);
    const node = input();
    const live = new Map<unknown, string>();
    for (const [name, track] of [['addEventListener', true], ['removeEventListener', false]] as const) {
      const native = node[name].bind(node) as (...args: unknown[]) => void;
      node[name] = ((type: string, listener: unknown, options: unknown) => {
        if (track) live.set(listener, type); else live.delete(listener);
        native(type, listener, options);
      }) as never;
    }
    await userEvent.click(byId('trigger'));
    expect([...live.values()]).toEqual(expect.arrayContaining(['change', 'cancel']));
    unmount();
    await settle();
    expect([...live.values()]).toEqual([]);
  });

  it('sends the files on screen after a refused, a removed and a reset choice', async () => {
    const onReject = vi.fn();
    const { reported } = await mount({ accept: '.txt', multiple: true, onReject });
    await choose(file('a.txt'), file('b.txt'));
    await choose(file('c.png', 'image/png'));
    expect(onReject.mock.calls).toEqual([['type']]);
    expect([app(), sent()]).toEqual([['a.txt', 'b.txt'], ['a.txt', 'b.txt']]);
    await userEvent.click(byId('delete-0'));
    await settle();
    expect([app(), sent()]).toEqual([['b.txt'], ['b.txt']]);
    byId<HTMLFormElement>('form').reset();
    await settle();
    expect([app(), sent()]).toEqual([[], []]);
    expect(reported()).toEqual([['a.txt', 'b.txt'], ['b.txt'], []]);
  });
});
