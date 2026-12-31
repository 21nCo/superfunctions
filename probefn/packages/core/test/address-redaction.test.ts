import { describe, expect, it } from 'vitest';
import { redactSensitiveData } from '@probefn/storage';

import { scanCheckpointHtml } from '../../../test/checkpoint-redaction.js';

const usernames = ['admin', 'deploy', 'postgres', 'api-user', 'password', 'token', 'session', 'api_key'];
const hosts = ['db.test.local:5432', 'db.test.local', 'session:8443'];
const formats = [
  (url: string) => `Open ${url} before continuing.`,
  (url: string) => JSON.stringify({ url, page: 'home' }),
];
const addresses = usernames.flatMap(username => hosts.flatMap(host => formats.map(format => ({
  text: format(`https://${username}:test-value@${host}/app`),
  expected: format(`https://${username}:[REDACTED]@${host}/app`),
}))));

describe('address redaction', () => {
  it.each(addresses)('masks the password in $text', ({ text, expected }) => {
    expect.soft(redactSensitiveData({ text }).value.text).toBe(expected);
    expect(scanCheckpointHtml(`<p>${text}</p>`).result.value).toBe(`<p>${expected}</p>`);
  });

  it('keeps two text nodes that only form an address when joined', () => {
    const html = '<p><b>https://docs.test:8443</b><span>person@example.test</span></p>';
    expect(scanCheckpointHtml(html).result.value).toBe(html);
  });

  it.each([
    ['public JSON numbers and switches', '{"max_tokens":4096,"tokenEnabled":true}', 'script'],
    ['a neighbouring label', 'Password helps protect your account.', 'label'],
    ['JSON Lines', '{"password":"Password strength","status":"ready"}\n{"page":"home"}', 'pre'],
    ['a style line', '.notice { --session-color: red; color: blue; }', 'style'],
    ['picture text', 'Session overview', 'text'],
    ['a public port in pipe-separated text', 'Docs|https://docs.test:8443' + '|person@example.test', 'p'],
    ['a public port in a query parameter', 'https://portal.example.test/?next=https://docs.example.test:8443' + '&contact=help@example.test', 'p'],
    ['a public port in a stylesheet', '.card{--source:url(https://cdn.example.test:8443' + ')@owner; color:blue}', 'style'],
  ])('keeps %s', (_, text, tag) => {
    const element = `<${tag}>${text}</${tag}>`;
    const html = tag === 'text' ? `<svg>${element}</svg>` : `<p>Overview</p>${element}`;
    expect(redactSensitiveData({ text }).value.text).toBe(text);
    expect(scanCheckpointHtml(html).result.value).toBe(html);
  });

  it('masks one text node and its link while keeping the neighbouring label', () => {
    const url = 'https://reader:test-value@host.test/app';
    const link = `<a href="${url}">${url}</a><span>Account help</span>`;
    expect(scanCheckpointHtml(link).result.value).toBe(link.replaceAll('test-value', '[REDACTED]'));
  });
});
