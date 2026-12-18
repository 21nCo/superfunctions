import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
// @ts-expect-error The build script is plain JavaScript without declarations.
import { declareGeneratedProps, inferredIndexDeclaration, inferredPartDeclaration, parseIndexSource, typedIndexDeclaration, typedPartDeclaration } from '../scripts/declare-generated-props.mjs';

const packageRoot = fileURLToPath(new URL('..', import.meta.url));
let root = '';
let srcDir = '';
let distDir = '';

// One real generated primitive (input: InputRoot and its index) with the declarations svelte-package emits for it.
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'uifn-declare-props-'));
  srcDir = path.join(root, 'src');
  distDir = path.join(root, 'dist');
  cpSync(path.join(packageRoot, 'src', 'generated', 'input'), path.join(srcDir, 'generated', 'input'), { recursive: true });
  const index = parseIndexSource(readFileSync(path.join(srcDir, 'generated', 'input', 'index.ts'), 'utf8'));
  mkdirSync(path.join(distDir, 'generated', 'input'), { recursive: true });
  writeFileSync(path.join(distDir, 'generated', 'input', 'InputRoot.svelte.d.ts'), inferredPartDeclaration('InputRoot'));
  writeFileSync(path.join(distDir, 'generated', 'input', 'index.d.ts'), inferredIndexDeclaration(index));
  writeFileSync(path.join(distDir, 'index.d.ts'), "export * from './generated/input/index.js';\n");
});

afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
});

const read = (relative: string) => readFileSync(path.join(distDir, relative), 'utf8');

describe('declareGeneratedProps', () => {
  it('types the inferred part and index declarations by the source props, and leaves typed ones alone', () => {
    expect(declareGeneratedProps({ srcDir, distDir })).toEqual({ parts: 1, primitives: 1, rewritten: 2 });
    expect(read('generated/input/InputRoot.svelte.d.ts')).toBe(typedPartDeclaration('InputRoot'));
    expect(read('generated/input/InputRoot.svelte.d.ts')).toContain('variant?: StyledVariant;');
    expect(read('generated/input/index.d.ts')).toBe(typedIndexDeclaration({ parts: ['InputRoot'], primitive: 'Input', members: [['Root', 'InputRoot']] }));
    expect(declareGeneratedProps({ srcDir, distDir })).toEqual({ parts: 1, primitives: 1, rewritten: 0 });
  });

  it('fails and writes nothing when an emitted declaration is not the expected shape', () => {
    writeFileSync(path.join(distDir, 'generated', 'input', 'index.d.ts'), 'export declare const InputRoot: unknown;\n');
    expect(() => declareGeneratedProps({ srcDir, distDir })).toThrow(/index\.d\.ts is not the declaration svelte-package was expected to emit/);
    expect(read('generated/input/InputRoot.svelte.d.ts')).toBe(inferredPartDeclaration('InputRoot'));
  });

  it('fails when a generated source is not the shape the generator writes', () => {
    const part = path.join(srcDir, 'generated', 'input', 'InputRoot.svelte');
    writeFileSync(part, readFileSync(part, 'utf8').replace('variant?: StyledVariant;', 'variant?: string;'));
    expect(() => declareGeneratedProps({ srcDir, distDir })).toThrow(/InputRoot\.svelte is not a generated part/);
    const index = path.join(srcDir, 'generated', 'input', 'index.ts');
    cpSync(path.join(packageRoot, 'src', 'generated', 'input', 'InputRoot.svelte'), part);
    writeFileSync(index, `${readFileSync(index, 'utf8')}export const Extra = 1;\n`);
    expect(() => declareGeneratedProps({ srcDir, distDir })).toThrow(/index\.ts is not the generated index/);
  });

  it('fails when the root declaration is missing', () => {
    rmSync(path.join(distDir, 'index.d.ts'));
    expect(() => declareGeneratedProps({ srcDir, distDir })).toThrow(/index\.d\.ts is missing/);
  });

  it('fails on a declaration it has no source for and on inferred props outside the generated parts', () => {
    writeFileSync(path.join(distDir, 'generated', 'input', 'Stray.svelte.d.ts'), inferredPartDeclaration('Stray'));
    expect(() => declareGeneratedProps({ srcDir, distDir })).toThrow(/Stray\.svelte\.d\.ts has no generated source/);
    rmSync(path.join(distDir, 'generated', 'input', 'Stray.svelte.d.ts'));
    writeFileSync(path.join(distDir, 'batch.d.ts'), `export ${inferredPartDeclaration('Batch')}`);
    expect(() => declareGeneratedProps({ srcDir, distDir })).toThrow(/batch\.d\.ts carries inferred styled props/);
  });
});
