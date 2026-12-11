import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { buildDownloadHeaders } from '../download-headers.js';

/**
 * FILE-47 (F-04): the Python proxy download helper
 * (filefn/python/filefn/server/downloads.py) must emit the same headers as
 * buildDownloadHeaders. The Python suite replays the shared fixture below; this
 * test keeps that fixture equal to what this TypeScript policy produces now, so
 * a policy change here fails until the fixture is regenerated (and the Python
 * port then has to follow it).
 *
 * Regenerate after an intended policy change:
 *   FILEFN_UPDATE_PYTHON_PARITY=1 npx vitest run src/__tests__/download-headers-python-parity.test.ts
 */
const FIXTURE_URL = new URL('../../../python/tests/fixtures/download_headers_parity.json', import.meta.url);

const CONTENT_TYPES = [
  'image/png', 'IMAGE/JPG', 'image/jpeg; quality=high', 'Image/PNG; x=1', 'image/png;', 'image/png;; q=1', ' image/png\t',
  'image/png \t; a=b', '﻿image/png', '\u001cimage/png', 'image /png', 'image/webp', 'image/avif', 'image/bmp', 'image/gif',
  'text/html', 'Text/HTML; charset=utf-8', 'image/svg+xml', 'IMAGE/SVG+XML; charset=utf-8', 'application/xhtml+xml', 'text/xml',
  'application/javascript', 'text/javascript', 'application/octet-stream', 'application/x-unknown', '', 'constructor', '__proto__/x',
  'application/pdf', 'application/pdf; garbage', 'application/pdf; name="a;b"', 'application/pdf; name="Ω"', 'application/pdf; name="a\\"b"',
  'application/pdf; name="unterminated', 'application/pdf; name="a\\', 'application/pdf; x=1, text/html', 'application/pdf, text/html',
  'text/plain', 'text/plain; charset=UTF-16LE', 'text/plain;charset="utf-8"', 'text/plain; note=";charset=windows-1252"; charset=utf-8',
  'text/plain; charset="iso_8859-2:1987"', 'text/plain; charset="a\\"b c"', 'text/plain; charset=utf-8; charset=latin1',
  'text/plain; CHARSET=Latin1', 'text/plain; charset=""', `text/plain; charset="${'x'.repeat(41)}"`,
  'audio/mp3', 'audio/x-wav', 'audio/x-m4a', 'video/mp4', 'video/quicktime', 'multipart/x-mixed-replace; boundary=x',
];

const FILE_NAMES: (string | null)[] = [
  null, '', 'photo.png', 'résumé "x".html', 'a\uD800.txt', '\uDC00b.txt', '\u{1F600}.png', '日本語.txt', 'tab\tname.txt', "a'b(c)*d!~.txt",
  'back\\slash.txt', '  spaced  ', 'é', `${'é'.repeat(300)}.pdf`, `${'\u{1F600}'.repeat(96)}.pdf`, `${'a'.repeat(120)}.txt`,
  'x'.repeat(600), `${'b'.repeat(600)}.extensiontoolong`, `${'c'.repeat(600)}.pdf\n`, 'é'.repeat(600), `.${'é'.repeat(200)}`,
  'report.final.PDF', 'line\nbreak.txt', '%41.txt', 'a+b=c&d.txt',
];

interface ParityCase {
  contentType: string;
  size: number;
  fileName: string | null;
  expected: Record<string, string>;
}

function buildCases(): ParityCase[] {
  const cases: ParityCase[] = [];
  const add = (contentType: string, size: number, fileName: string | null) =>
    cases.push({ contentType, size, fileName, expected: buildDownloadHeaders({ contentType, size, fileName }) });
  for (const contentType of CONTENT_TYPES) add(contentType, 5, 'photo.png');
  for (const fileName of FILE_NAMES) for (const contentType of ['image/png', 'text/html']) add(contentType, 0, fileName);
  return cases;
}

function serialize(cases: ParityCase[]): string {
  const fixture = {
    source: 'filefn/server/src/download-headers.ts buildDownloadHeaders',
    generator: 'filefn/server/src/__tests__/download-headers-python-parity.test.ts',
    cases,
  };
  return `${JSON.stringify(fixture, null, 1)}\n`;
}

describe('Python proxy download header parity fixture', () => {
  it('equals what buildDownloadHeaders produces for every fixture input', () => {
    const generated = serialize(buildCases());
    if (process.env.FILEFN_UPDATE_PYTHON_PARITY === '1') {
      writeFileSync(fileURLToPath(FIXTURE_URL), generated);
    }
    // Normalise line endings so a CRLF checkout compares equal.
    const committed = readFileSync(fileURLToPath(FIXTURE_URL), 'utf8').replace(/\r\n/g, '\n');
    // Compare parsed values first for a readable diff, then the bytes so key order stays stable.
    expect(JSON.parse(committed)).toEqual(JSON.parse(generated));
    expect(committed).toBe(generated);
  });

  it('covers inline and attachment outcomes the Python suite relies on', () => {
    const { cases } = JSON.parse(readFileSync(fileURLToPath(FIXTURE_URL), 'utf8')) as { cases: ParityCase[] };
    const dispositions = new Set(cases.map((c) => c.expected['Content-Disposition'].split(';')[0]));
    expect(dispositions).toEqual(new Set(['inline', 'attachment']));
    for (const c of cases) {
      expect(c.expected['X-Content-Type-Options']).toBe('nosniff');
    }
  });
});
