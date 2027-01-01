import { expect, it } from 'vitest';
import { lex } from '../lexer.js';

const unclosed = (start: string, part: string, length: number) => start + part.repeat(length / part.length);

it.each([
  ['a regular expression of escaped slashes', unclosed('/', '\\/', 200_000) + '\n"kept"', 'script'],
  ['regular expression classes', unclosed('/[', '/[', 200_000) + '\n"kept"', 'script'],
  ['a double-quoted string', unclosed('"', '\\"', 200_000) + '\n"kept"', 'script'],
  ['a single-quoted string', unclosed("'", "\\'", 200_000) + '\n"kept"', 'script'],
  ['a script comment', '"kept"' + unclosed('/*', 'a/*', 600_000), 'script'],
  ['an SQL comment', "'kept'" + unclosed('/*', 'a/*', 600_000), 'sql'],
] as const)('reads %s that nothing closes in linear time', (_, source, language) => {
  const start = performance.now();
  const { comments, strings, code } = lex(source, language);
  expect(performance.now() - start).toBeLessThan(3_000);
  expect(comments).toEqual([]);
  expect(strings.map(entry => entry.value)).toEqual(language === 'sql' ? [] : ['kept']);
  expect(code).not.toContain('kept');
}, 120_000);

it('finds what closes inside a regular expression or comment that does not', () => {
  const { code } = lex('a = /[/b"/ + "c" + /\\/"/', 'script');
  expect(code).toBe('a = /[     + " " +      ');
  expect(lex("/* '/*' -- a\n'b' /*", 'sql').comments).toEqual([[8, 12]]);
});
