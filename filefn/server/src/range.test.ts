import { describe, expect, it } from 'vitest';
import { buildDownloadRangeHeaders } from './download-headers.js';
import { resolveDownloadRange, type RangePlan } from './range.js';

describe('resolveDownloadRange', () => {
  const etag = '"current"';
  const huge = '9'.repeat(400);

  it.each<[string | null, number, RangePlan]>([
    [null, 10, { status: 200 }],
    ['bytes=0-0', 10, { status: 206, start: 0, endInclusive: 0 }],
    ['bytes=5-', 10, { status: 206, start: 5, endInclusive: 9 }],
    ['bytes=5-99', 10, { status: 206, start: 5, endInclusive: 9 }],
    ['bytes=-5', 10, { status: 206, start: 5, endInclusive: 9 }],
    ['bytes=-10', 10, { status: 206, start: 0, endInclusive: 9 }],
    ['bytes=-99', 10, { status: 206, start: 0, endInclusive: 9 }],
    ['bytes=-0', 10, { status: 416 }],
    ['bytes=10-20', 10, { status: 416 }],
    ['bytes=0-', 0, { status: 416 }],
    ['bytes=-1', 0, { status: 200 }],
    ['bytes=-0', 0, { status: 416 }],
    ['', 10, { status: 200 }],
    ['bytes=-', 10, { status: 200 }],
    ['bytes=1', 10, { status: 200 }],
    ['bytes=1.0-2', 10, { status: 200 }],
    ['bytes=+1-2', 10, { status: 200 }],
    ['bytes=-1-2', 10, { status: 200 }],
    ['bytes=1--2', 10, { status: 200 }],
    ['bytes=20-10', 10, { status: 200 }],
    ['items=0-1', 10, { status: 200 }],
    ['bytes=0-1, 4-5', 10, { status: 200 }],
    ['bytes=10-11, 12-', 10, { status: 200 }],
    ['\tByTeS= 0001-00002 \t', 10, { status: 206, start: 1, endInclusive: 2 }],
    ['bytes =0-1', 10, { status: 200 }],
    ['bytes=0 -1', 10, { status: 200 }],
    ['bytes=0- 1', 10, { status: 200 }],
    ['bytes=0-1\n', 10, { status: 200 }],
    ['bytes=0-1', NaN, { status: 200 }],
    ['bytes=0-1', -1, { status: 200 }],
    ['bytes=0-1', 2 ** 53, { status: 200 }],
    ['bytes=9007199254740990-9007199254740992', Number.MAX_SAFE_INTEGER,
      { status: 206, start: 9007199254740990, endInclusive: 9007199254740990 }],
    ['bytes=9007199254740993-9007199254740992', 10, { status: 200 }],
    [`bytes=${huge}-${huge}`, 10, { status: 416 }],
    [`bytes=${huge}1-${huge}0`, 10, { status: 200 }],
    [`bytes=2-${huge}`, 10, { status: 206, start: 2, endInclusive: 9 }],
    [`bytes=-${huge}`, 10, { status: 206, start: 0, endInclusive: 9 }],
  ])('resolves %j for size %s', (range, size, expected) => {
    expect(resolveDownloadRange({ range, ifRange: null, etag, size })).toEqual(expected);
  });

  it.each<[string | null, string, string, RangePlan]>([
    ['bytes=2-3', etag, etag, { status: 206, start: 2, endInclusive: 3 }],
    ['bytes=2-3', ` \t${etag}\t `, etag, { status: 206, start: 2, endInclusive: 3 }],
    ['bytes=2-3', '""', '""', { status: 206, start: 2, endInclusive: 3 }],
    ['bytes=10-', etag, etag, { status: 416 }],
    ['bytes=10-', '"old"', etag, { status: 200 }],
    ['bytes=2-3', '"Current"', etag, { status: 200 }],
    ['bytes=2-3', `W/${etag}`, etag, { status: 200 }],
    ['bytes=2-3', `W/${etag}`, `W/${etag}`, { status: 200 }],
    ['bytes=2-3', etag, `W/${etag}`, { status: 200 }],
    ['bytes=2-3', etag, '', { status: 200 }],
    ['bytes=2-3', '', '', { status: 200 }],
    ['bytes=2-3', 'current', 'current', { status: 200 }],
    ['bytes=2-3', 'Wed, 21 Oct 2015 07:28:00 GMT', etag, { status: 200 }],
    ['bytes=2-3', `${etag}, "old"`, etag, { status: 200 }],
    [null, etag, etag, { status: 200 }],
  ])('resolves %j with If-Range %j and ETag %j', (range, ifRange, entityTag, expected) => {
    expect(resolveDownloadRange({ range, ifRange, etag: entityTag, size: 10 })).toEqual(expected);
  });
});

describe('buildDownloadRangeHeaders', () => {
  it.each<[RangePlan, number, Record<string, string>]>([
    [{ status: 200 }, 10, { 'Accept-Ranges': 'bytes', 'Content-Length': '10' }],
    [{ status: 200 }, 0, { 'Accept-Ranges': 'bytes', 'Content-Length': '0' }],
    [{ status: 206, start: 2, endInclusive: 4 }, 10,
      { 'Accept-Ranges': 'bytes', 'Content-Length': '3', 'Content-Range': 'bytes 2-4/10' }],
    [{ status: 416 }, 10, { 'Accept-Ranges': 'bytes', 'Content-Length': '0', 'Content-Range': 'bytes */10' }],
    [{ status: 416 }, 0, { 'Accept-Ranges': 'bytes', 'Content-Length': '0', 'Content-Range': 'bytes */0' }],
  ])('builds headers for %j and size %s', (plan, size, expected) => {
    expect(buildDownloadRangeHeaders(plan, size)).toEqual(expected);
  });
});
