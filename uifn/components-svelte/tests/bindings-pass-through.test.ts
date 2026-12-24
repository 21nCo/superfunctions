// @vitest-environment jsdom
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import { tick } from 'svelte';
import BindingsPassThroughHarness from './fixtures/BindingsPassThroughHarness.svelte';

const testsRoot = path.dirname(fileURLToPath(import.meta.url));
const headlessRoot = path.resolve(testsRoot, '../../svelte/lib/generated');
const styledRoot = path.resolve(testsRoot, '../src/generated');

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

async function settle(): Promise<void> {
  for (let index = 0; index < 6; index += 1) {
    await tick();
    await Promise.resolve();
  }
}

const element = <T extends HTMLElement = HTMLElement>(id: string) => screen.getByTestId<T>(id);
const state = () => JSON.parse(element('state').textContent ?? '{}') as Record<string, unknown>;
const bindableProps = (source: string) => [...source.matchAll(/(\w+) = \$bindable\(/g)].map(([, name]) => name!);

describe('styled parts pass bindings through', () => {
  it('binds every bindable prop of the headless part', () => {
    let parts = 0;
    const missing: string[] = [];
    for (const primitive of readdirSync(styledRoot)) {
      for (const file of readdirSync(path.join(styledRoot, primitive)).filter((name) => name.endsWith('.svelte'))) {
        parts += 1;
        const styled = readFileSync(path.join(styledRoot, primitive, file), 'utf8');
        const exportName = file.slice(0, -'.svelte'.length);
        const index = readFileSync(path.join(headlessRoot, primitive, 'index.ts'), 'utf8');
        const headless = new RegExp(`import ${exportName}Component from '\\./(\\w+\\.svelte)'`).exec(index)![1]!;
        for (const name of bindableProps(readFileSync(path.join(headlessRoot, primitive, headless), 'utf8'))) {
          if (!bindableProps(styled).includes(name) || !new RegExp(`<HeadlessPart .*bind:${name}\\b`).test(styled)) missing.push(`${exportName}.${name}`);
        }
      }
    }
    expect(parts).toBeGreaterThan(400);
    expect(missing).toEqual([]);
  });

  it('brings a change by the person to the bound variable', async () => {
    render(BindingsPassThroughHarness);
    await settle();
    expect(element('ref').textContent).toBe('INPUT');
    await fireEvent.input(element('input'), { target: { value: 'typed' } });
    await fireEvent.input(element('textarea'), { target: { value: 'written' } });
    await fireEvent.click(element('checkbox'));
    await fireEvent.click(element('toggle'));
    await fireEvent.click(element('radio-b'));
    await fireEvent.change(element('select'), { target: { value: 'b' } });
    await settle();
    expect(state()).toEqual({ input: 'typed', textarea: 'written', checked: true, pressed: true, radio: 'b', select: 'b' });
  });

  it('brings a change of the variable to the screen, and a removed file back to the variable', async () => {
    render(BindingsPassThroughHarness);
    await settle();
    await fireEvent.click(element('set'));
    await settle();
    expect(element<HTMLInputElement>('input').value).toBe('set');
    expect(element<HTMLTextAreaElement>('textarea').value).toBe('set');
    expect(element('checkbox').getAttribute('aria-checked')).toBe('true');
    expect(element('toggle').getAttribute('aria-pressed')).toBe('true');
    expect(element('radio-b').getAttribute('aria-checked')).toBe('true');
    expect(element<HTMLSelectElement>('select').value).toBe('b');
    expect(element('files-status').dataset.count).toBe('1');

    await fireEvent.click(element('files-delete'));
    await settle();
    expect(state().files).toBe(0);
    expect(element('files-status').dataset.count).toBe('0');
  });

  it('works without any binding and logs nothing', async () => {
    const warn = vi.spyOn(console, 'warn');
    const error = vi.spyOn(console, 'error');
    render(BindingsPassThroughHarness, { props: { bound: false } });
    await settle();
    await fireEvent.input(element('input'), { target: { value: 'typed' } });
    await fireEvent.click(element('checkbox'));
    await fireEvent.click(element('toggle'));
    await settle();
    expect(element<HTMLInputElement>('input').value).toBe('typed');
    expect(element('checkbox').getAttribute('aria-checked')).toBe('true');
    expect(element('toggle').getAttribute('aria-pressed')).toBe('true');
    expect(warn).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  });
});
