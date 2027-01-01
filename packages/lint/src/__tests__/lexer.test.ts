import { expect, it } from 'vitest';
import { lex } from '../lexer.js';

const unclosed = (start: string, part: string, length: number) => start + part.repeat(length / part.length);

it.each([
  ['a regular expression of escaped slashes', unclosed('/', '\\/', 400_000) + '\n"kept"', 'script'],
  ['regular expression classes', unclosed('/[', '/[', 400_000) + '\n"kept"', 'script'],
  ['a double-quoted string', unclosed('"', '\\"', 400_000) + '\n"kept"', 'script'],
  ['a single-quoted string', unclosed("'", "\\'", 400_000) + '\n"kept"', 'script'],
  ['a script comment', '"kept"' + unclosed('/*', 'a/*', 1_200_000), 'script'],
  ['an SQL comment', "'kept'" + unclosed('/*', 'a/*', 1_200_000), 'sql'],
  ['an embedded regular expression of escaped slashes', unclosed('<script>"kept";/', '\\/', 600_000) + '</script>', 'markup'],
  ['embedded regular expression classes', unclosed('<script>"kept";/[', '/[', 400_000) + '</script>]/', 'markup'],
  ['an embedded double-quoted string', unclosed('<script>"kept";"', '\\"', 400_000) + '</script>"', 'markup'],
  ['an embedded single-quoted string', unclosed('<script>"kept";\'', "\\'", 400_000) + "</script>'", 'markup'],
  ['an embedded comment', unclosed('<script>"kept"/*', 'a/*', 900_000) + '</script>*/', 'markup'],
  ['an embedded comment, with sites,', unclosed('<script>"kept"/*', 'a/*', 900_000) + '</script>*/', 'html'],
] as const)('reads %s that nothing closes in its script in linear time', (_, source, language) => {
  const start = performance.now();
  const { comments, strings, code } = language === 'html' ? lex(source, 'markup', { sites: 'html' }) : lex(source, language);
  expect(performance.now() - start).toBeLessThan(10_000);
  expect(comments).toEqual([]);
  expect(strings.map(entry => entry.value)).toEqual(language === 'sql' ? [] : ['kept']);
  expect(code).not.toContain('kept');
}, 300_000);

it('finds what closes inside a regular expression or comment that does not', () => {
  const { code } = lex('a = /[/b"/ + "c" + /\\/"/', 'script');
  expect(code).toBe('a = /[     + " " +      ');
  expect(lex("/* '/*' -- a\n'b' /*", 'sql').comments).toEqual([[8, 12]]);
  const scripts = lex('<script>/* "a"</script><script>/* */ "b" + /[/c"/</script>]/', 'markup');
  expect(scripts.strings.map(entry => entry.value)).toEqual(['a', 'b']);
  expect(scripts.comments).toEqual([[31, 36]]);
  expect(scripts.code).not.toContain('c');
});
