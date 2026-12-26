import * as ts from 'typescript';
import { describe, expect, it } from 'vitest';

import { evaluateLiteral, findCalls, findImports, parseSourceFile } from '../source/ts.js';

describe('source helpers', () => {
  it('finds calls in source order, by callee when asked', () => {
    const source = parseSourceFile('example.ts', 'outer(inner()); api.create();');
    const callees = (calls: ts.CallExpression[]) => calls.map((call) => call.expression.getText());
    expect(callees(findCalls(source))).toEqual(['outer', 'inner', 'api.create']);
    expect(callees(findCalls(source, (name) => name === 'inner'))).toEqual(['inner']);
  });

  it('finds every form of module reference', () => {
    const source = parseSourceFile('example.ts', `
      import a from 'default';
      import 'side-effect';
      import type { B } from 'type';
      export { c } from 're-export';
      export const local = 1;
      import d = require('import-equals');
      const e = require('require');
      const f = import('dynamic');
      const g = import(name);
      type H = import('import-type').H;
      type I = typeof import('typeof-import-type');
      type J = Array<import('nested-import-type').J<import('type-argument').K>>;
    `);
    expect(findImports(source).map(({ specifier }) => specifier)).toEqual([
      'default', 'side-effect', 'type', 're-export', 'import-equals', 'require', 'dynamic',
      'import-type', 'typeof-import-type', 'nested-import-type', 'type-argument',
    ]);
  });

  it('finds the imports in JSDoc of a JavaScript file, where they are types', () => {
    const content = `
      /** @import { A } from 'import-tag' */
      /** @typedef {import('typedef').B} B */
      /** @type {import('type-tag').C<import('type-argument').D>} */
      const c = require('require');
      /** @param {import('param').E} e */
      function f(e) {
        return /** @type {import('cast').G} */ (e);
      }
      /** @type {import('arrow').H} */
      h => h;
      /** Mentions import('prose') only in text. */
      export { c };
      /** @typedef {import('end-of-file').I} I */
    `;
    const specifiers = (file: string) => findImports(parseSourceFile(file, content)).map(({ specifier }) => specifier);
    expect(specifiers('example.js')).toEqual([
      'import-tag', 'typedef', 'type-tag', 'type-argument', 'require', 'param', 'cast', 'arrow', 'end-of-file',
    ]);
    expect(specifiers('example.ts')).toEqual(['require']);
  });

  it('evaluates literals, and identifiers only through a resolver', () => {
    const source = parseSourceFile('example.ts', "run({ a: [1, 'two', null], b: other, c: make(3), d: () => 1 } as const);");
    const [argument] = findCalls(source, (name) => name === 'run')[0].arguments;
    const rest = { a: [1, 'two', null], c: { __functionCall: 'make', __args: [3] }, d: { __function: true } };
    expect(evaluateLiteral(argument)).toEqual({ ...rest, b: undefined });
    expect(evaluateLiteral(argument, () => ts.factory.createStringLiteral('found'))).toEqual({ ...rest, b: 'found' });
  });

  it('evaluates identifiers whose initializers form a cycle to undefined', () => {
    const source = parseSourceFile('example.ts', 'run({ a, b: [b, 1], c, d: c });');
    const initializers: Record<string, string> = { a: 'b', b: '{ a, self: b }', c: "'shared'" };
    const nodes = Object.fromEntries(Object.entries(initializers).map(([name, text]) => {
      const [call] = findCalls(parseSourceFile(`${name}.ts`, `run(${text});`));
      return [name, call.arguments[0]];
    }));
    const b = { a: undefined, self: undefined };
    expect(evaluateLiteral(findCalls(source)[0].arguments[0], (identifier) => nodes[identifier.text] ?? null))
      .toEqual({ a: b, b: [b, 1], c: 'shared', d: 'shared' });
  });
});
