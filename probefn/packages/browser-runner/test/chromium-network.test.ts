import { EventEmitter } from 'node:events';
import type { Page } from 'playwright';
import { networkRequestEventSchema } from '@probefn/contracts';
import { expect, it, vi } from 'vitest';

import { captureChromiumNetwork, captureTargetRequests } from '../src/chromium-network.js';

function fakeTarget(targetType = 'page') {
  const events = new EventEmitter();
  return {
    transport: { targetType, on: events.on.bind(events) },
    emit: events.emit.bind(events),
  };
}

const now = () => '2026-01-01T00:00:00.000Z';
const pageUrl = () => 'https://example.invalid/';

function startRequest(
  target: ReturnType<typeof fakeTarget>,
  path: string,
  fields: Record<string, unknown> = {},
) {
  target.emit('Network.requestWillBeSent', {
    requestId: 'shared-id', request: { url: pageUrl() + path, method: 'GET' },
    wallTime: Date.parse(now()) / 1000, timestamp: 1, type: 'Fetch', ...fields,
  });
}

it('keeps redirect, failure and interruption state local to each Chromium target', () => {
  const first = fakeTarget();
  const second = fakeTarget();
  const append = vi.fn();
  const firstRequests = captureTargetRequests(first.transport, pageUrl, now, append);
  const secondRequests = captureTargetRequests(second.transport, pageUrl, now, append);
  startRequest(first, 'first/favicon.ico');
  startRequest(second, 'second/favicon.ico');
  startRequest(first, 'redirect', { timestamp: 2, redirectResponse: { status: 302 } });
  first.emit('Network.loadingFailed', { requestId: 'shared-id', timestamp: 3, errorText: 'net::ERR_ABORTED' });
  firstRequests.stop();
  secondRequests.stop();
  second.emit('Network.loadingFinished', { requestId: 'shared-id', timestamp: 4, encodedBodyLength: 12 });
  expect(append.mock.calls.flat()).toEqual([
    expect.objectContaining({ url: pageUrl() + 'first/favicon.ico', status: 302, durationMs: 1000 }),
    expect.objectContaining({ url: pageUrl() + 'redirect', redirectedFromUrl: pageUrl() + 'first/favicon.ico',
      failureText: 'net::ERR_ABORTED', durationMs: 1000 }),
    expect.objectContaining({ url: pageUrl() + 'second/favicon.ico', interrupted: true }),
  ]);
});

it.each([undefined, 307])('moves a redirected favicon into its iframe with wire status %s', wireStatus => {
  const parent = fakeTarget();
  const child = fakeTarget();
  const sibling = fakeTarget();
  const append = vi.fn();
  const requests = captureTargetRequests(parent.transport, pageUrl, now, append);
  const attach = (target: ReturnType<typeof fakeTarget>, targetId: string) =>
    captureTargetRequests(target.transport, pageUrl, now, append, { requests, targetInfo: { targetId, type: 'iframe' } });
  const childRequests = attach(child, 'child-frame');
  const siblingRequests = attach(sibling, 'sibling-frame');
  const faviconUrl = pageUrl() + 'frame/favicon.ico';

  startRequest(parent, 'frame/favicon.ico', { type: 'Document', frameId: 'child-frame', loaderId: 'shared-id' });
  if (wireStatus !== undefined) {
    parent.emit('Network.responseReceivedExtraInfo', { requestId: 'shared-id', statusCode: wireStatus });
  }
  sibling.emit('Network.loadingFinished', { requestId: 'shared-id', timestamp: 2, encodedBodyLength: 99 });
  startRequest(sibling, 'sibling/favicon.ico');
  startRequest(child, 'document', {
    type: 'Document', frameId: 'child-frame', loaderId: 'shared-id', timestamp: 2,
    redirectResponse: { url: faviconUrl, status: 302 }, redirectHasExtraInfo: wireStatus !== undefined,
  });
  requests.stop();
  child.emit('Network.responseReceived', { requestId: 'shared-id', type: 'Document',
    response: { url: pageUrl() + 'document', status: 200 } });
  child.emit('Network.loadingFinished', { requestId: 'shared-id', timestamp: 3, encodedBodyLength: 12 });
  childRequests.stop();
  siblingRequests.stop();

  expect(append.mock.calls.flat()).toEqual([
    expect.objectContaining({ url: faviconUrl, status: wireStatus ?? 302, durationMs: 1000 }),
    expect.objectContaining({ url: pageUrl() + 'document', redirectedFromUrl: faviconUrl,
      status: 200, resourceType: 'document', responseBodySize: 12, durationMs: 1000 }),
    expect.objectContaining({ url: pageUrl() + 'sibling/favicon.ico', interrupted: true }),
  ]);
});

it.each([
  { name: 'before the request', beforeRequest: true, afterFailure: false, status: 403 },
  { name: 'after the CORS failure', beforeRequest: false, afterFailure: true, status: 403 },
  { name: 'unavailable at stop', beforeRequest: false, afterFailure: false, status: undefined },
])('preserves the favicon failure and its wire status when extra info arrives $name', ({
  beforeRequest, afterFailure, status,
}) => {
  const target = fakeTarget();
  const append = vi.fn();
  const requests = captureTargetRequests(target.transport, pageUrl, now, append);
  const emitWireStatus = () => target.emit('Network.responseReceivedExtraInfo', {
    requestId: 'shared-id', statusCode: 403, headers: { 'X-Fixture': 'test-header-value' },
  });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    if (beforeRequest) emitWireStatus();
    startRequest(target, 'favicon.ico');
    target.emit('Network.loadingFailed', {
      requestId: 'shared-id', timestamp: 2, errorText: 'net::ERR_FAILED',
      corsErrorStatus: { corsError: 'MissingAllowOriginHeader' },
    });
    expect(append).toHaveBeenCalledTimes(beforeRequest ? 1 : 0);
    if (afterFailure) emitWireStatus();
    requests.stop();
    expect(vi.getTimerCount()).toBe(0);
    emitWireStatus();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    requests.stop();
    vi.useRealTimers();
  }
  expect(append).toHaveBeenCalledExactlyOnceWith({
    ts: now(), source: 'browser', type: 'network-request', captureSource: 'chromium-cdp',
    url: pageUrl() + 'favicon.ico', method: 'GET', resourceType: 'fetch',
    pageUrl: pageUrl(), startedAt: now(), durationMs: 1000, failureText: 'net::ERR_FAILED',
    ...(status === undefined ? {} : { status }),
  });
});

it('matches ordered wire status codes to favicon redirect hops with extra info', () => {
  const target = fakeTarget();
  const append = vi.fn();
  const requests = captureTargetRequests(target.transport, pageUrl, now, append);
  startRequest(target, 'start');
  startRequest(target, 'favicon.ico', {
    timestamp: 2, redirectHasExtraInfo: true, redirectResponse: { url: pageUrl() + 'start', status: 302 },
  });
  startRequest(target, 'cached-redirect', {
    timestamp: 3, redirectHasExtraInfo: true, redirectResponse: { url: pageUrl() + 'favicon.ico', status: 302 },
  });
  startRequest(target, 'icon.png', {
    timestamp: 4, redirectHasExtraInfo: false, redirectResponse: { url: pageUrl() + 'cached-redirect', status: 308 },
  });
  for (const statusCode of [302, 307, 304]) {
    target.emit('Network.responseReceivedExtraInfo', { requestId: 'shared-id', statusCode });
  }
  target.emit('Network.responseReceived', {
    requestId: 'shared-id', hasExtraInfo: true, response: { url: pageUrl() + 'icon.png', status: 200 }, type: 'Image',
  });
  target.emit('Network.loadingFinished', { requestId: 'shared-id', timestamp: 5, encodedBodyLength: 42 });
  requests.stop();
  expect(append.mock.calls.map(([row]) => [row.url, row.status, row.redirectedFromUrl, row.responseBodySize])).toEqual([
    [pageUrl() + 'favicon.ico', 307, pageUrl() + 'start', undefined],
    [pageUrl() + 'cached-redirect', 308, pageUrl() + 'favicon.ico', undefined],
    [pageUrl() + 'icon.png', 304, pageUrl() + 'cached-redirect', 42],
  ]);
});

it.each([
  {
    name: 'a failure before the load signal', events: [
      ['Network.loadingFailed', { timestamp: 2, errorText: 'net::ERR_ABORTED' }],
      ['Inspector.workerScriptLoaded', {}],
    ],
    outcome: { durationMs: 1000, failureText: 'net::ERR_ABORTED' }, partial: false, settledBy: 'network',
  },
  {
    name: 'a finish without a response', events: [['Network.loadingFinished', { timestamp: 2, encodedBodyLength: 12 }]],
    outcome: { durationMs: 1000, responseBodySize: 12, outcomeUnavailable: true }, partial: true, settledBy: 'network',
  },
  {
    name: 'a response and finish after the load signal', events: [
      ['Inspector.workerScriptLoaded', {}],
      ['Network.responseReceived', { response: { status: 200 }, type: 'Script' }],
      ['Network.loadingFinished', { timestamp: 2, encodedBodyLength: 99 }],
    ],
    outcome: { durationMs: 1000, responseBodySize: 99, status: 200 }, partial: false, settledBy: 'network',
  },
  {
    name: 'a failure after the load signal', events: [
      ['Inspector.workerScriptLoaded', {}],
      ['Network.loadingFailed', { timestamp: 2, errorText: 'net::ERR_ABORTED' }],
    ],
    outcome: { durationMs: 1000, failureText: 'net::ERR_ABORTED' }, partial: false, settledBy: 'network',
  },
  {
    name: 'a Network outcome still owned by the parent after the load signal', events: [
      ['Inspector.workerScriptLoaded', {}],
      ['Network.responseReceived', { response: { status: 200 }, type: 'Script' }, 'parent'],
      ['Network.loadingFinished', { timestamp: 2, encodedBodyLength: 99 }, 'parent'],
    ],
    outcome: { durationMs: 1000, responseBodySize: 99, status: 200 }, partial: false, settledBy: 'network',
  },
  {
    name: 'a wire response from the parent with completion in the worker', events: [
      ['Network.responseReceivedExtraInfo', { statusCode: 304 }, 'parent'],
      ['Network.responseReceived', { response: { status: 200 }, type: 'Script', hasExtraInfo: true }],
      ['Network.loadingFinished', { timestamp: 2, encodedBodyLength: 99 }],
    ],
    outcome: { durationMs: 1000, responseBodySize: 99, status: 304 }, partial: false, settledBy: 'network',
  },
  ...(['grace', 'stop'] as const).map(settledBy => ({
    name: `a load signal without a finish, settled by ${settledBy}`,
    events: [['Inspector.workerScriptLoaded', {}]] as const,
    outcome: { durationMs: 250, outcomeUnavailable: true }, partial: true, settledBy,
  })),
  {
    name: 'a load signal after a response without a finish', events: [
      ['Network.responseReceived', { response: { status: 200 }, type: 'Script' }],
      ['Inspector.workerScriptLoaded', {}],
    ],
    outcome: { durationMs: 250, status: 200 }, partial: false, settledBy: 'grace',
  },
  {
    name: 'a redirect delivered after the load signal without a finish', events: [
      ['Inspector.workerScriptLoaded', {}],
      ['Network.requestWillBeSent', {
        request: { url: pageUrl() + 'worker.js', method: 'GET' }, type: 'Script',
        wallTime: Date.parse(now()) / 1000, timestamp: 2,
        redirectResponse: { url: pageUrl() + 'worker/favicon.ico', status: 302 },
      }, 'parent'],
      ['Network.responseReceived', { response: { status: 200 }, type: 'Script' }],
    ],
    outcome: { url: pageUrl() + 'worker.js', redirectedFromUrl: pageUrl() + 'worker/favicon.ico',
      durationMs: 0, status: 200 }, partial: false, settledBy: 'grace',
  },
] as const)('records worker main script evidence for $name', ({ events, outcome, partial, settledBy }) => {
  const parent = fakeTarget();
  const worker = fakeTarget('worker');
  const append = vi.fn();
  const requests = captureTargetRequests(parent.transport, pageUrl, now, append);
  const workerRequests = captureTargetRequests(worker.transport, pageUrl, now, append, {
    requests, targetInfo: { targetId: 'shared-id', type: 'worker' },
  });
  const redirects = 'redirectedFromUrl' in outcome
    ? [expect.objectContaining({ url: outcome.redirectedFromUrl, status: 302, durationMs: 1000 })]
    : [];

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const clock = vi.spyOn(performance, 'now').mockReturnValue(100);
  try {
    startRequest(parent, 'worker/favicon.ico', { type: 'Script' });
    clock.mockReturnValue(350);
    for (const [event, fields, session] of events) {
      const target = session === 'parent' ? parent : worker;
      target.emit(event, { requestId: 'shared-id', ...fields });
    }
    clock.mockReturnValue(5000);
    if (settledBy !== 'network') {
      expect(append.mock.calls.flat()).toEqual(redirects);
      expect(vi.getTimerCount()).toBe(1);
      worker.emit('Inspector.workerScriptLoaded', {});
      if (settledBy === 'grace') vi.advanceTimersByTime(1000);
      else workerRequests.stop();
    }
    expect(vi.getTimerCount()).toBe(0);
    expect(append).toHaveBeenCalledTimes(redirects.length + (partial ? 2 : 1));
    worker.emit('Inspector.workerScriptLoaded', {});
    worker.emit('Network.loadingFinished', { requestId: 'shared-id', timestamp: 6, encodedBodyLength: 99 });
    vi.runAllTimers();
  } finally {
    workerRequests.stop();
    requests.stop();
    clock.mockRestore();
    vi.useRealTimers();
  }

  expect(append.mock.calls.flat()).toEqual([
    ...redirects,
    expect.objectContaining({ url: pageUrl() + 'worker/favicon.ico', resourceType: 'script',
      method: 'GET', startedAt: now(), ...outcome }),
    ...(partial ? [expect.objectContaining({ type: 'network-capture-partial', targetType: 'worker',
      reason: 'chromium-request-outcome-unavailable' })] : []),
  ]);
  const row = networkRequestEventSchema.parse(append.mock.calls[redirects.length]?.[0]);
  expect(row).not.toHaveProperty('interrupted');
  expect('status' in row ? row.status : undefined).toBe('status' in outcome ? outcome.status : undefined);
  expect('failureText' in row ? row.failureText : undefined).toBe('failureText' in outcome ? outcome.failureText : undefined);
  expect(row.responseBodySize).toBe('responseBodySize' in outcome ? outcome.responseBodySize : undefined);
});

it.each([
  { sent: true, outcome: { status: 101, startedAt: '2026-01-01T00:00:05.000Z', durationMs: 125 } },
  { sent: false, outcome: { interrupted: true, startedAt: now(), durationMs: 400 } },
])('uses the right timing for a WebSocket handshake with sent=$sent', ({ sent, outcome }) => {
  const target = fakeTarget();
  const append = vi.fn();
  const requests = captureTargetRequests(target.transport, pageUrl, now, append);
  const requestId = 'test-socket';
  const url = 'wss://example.invalid/socket';
  const clock = vi.spyOn(performance, 'now').mockReturnValue(100);
  try {
    target.emit('Network.webSocketCreated', { requestId, url });
    clock.mockReturnValue(500);
    if (sent) {
      target.emit('Network.webSocketWillSendHandshakeRequest', {
        requestId, timestamp: 10, wallTime: Date.parse(outcome.startedAt) / 1000,
      });
      target.emit('Network.webSocketHandshakeResponseReceived', { requestId, timestamp: 10.125, response: { status: 101 } });
    }
    requests.stop();
  } finally {
    clock.mockRestore();
  }
  expect(append.mock.calls.flat()).toEqual([
    expect.objectContaining({ url, method: 'GET', resourceType: 'websocket', ...outcome }),
  ]);
});

it('preserves a favicon redirect and its body size when the final response status is unavailable', () => {
  const target = fakeTarget();
  const append = vi.fn();
  const requests = captureTargetRequests(target.transport, pageUrl, now, append);
  const faviconUrl = pageUrl() + 'favicon.ico';
  startRequest(target, 'favicon.ico');
  startRequest(target, 'icon.png', { timestamp: 2, redirectResponse: { url: faviconUrl, status: 302 } });
  target.emit('Network.loadingFinished', { requestId: 'shared-id', timestamp: 3, encodedBodyLength: 12 });
  requests.stop();

  const [redirect, completed, marker] = append.mock.calls.flat();
  expect(append).toHaveBeenCalledTimes(3);
  expect(redirect).toMatchObject({ url: faviconUrl, status: 302, durationMs: 1000 });
  expect(completed).toMatchObject({ url: pageUrl() + 'icon.png', redirectedFromUrl: faviconUrl,
    outcomeUnavailable: true, responseBodySize: 12, durationMs: 1000 });
  expect(networkRequestEventSchema.safeParse(completed).success).toBe(true);
  expect(networkRequestEventSchema.safeParse({ ...completed, failureText: 'test failure' }).success).toBe(false);
  expect(networkRequestEventSchema.safeParse({ ...completed, status: 200 }).success).toBe(false);
  expect(marker).toMatchObject({ type: 'network-capture-partial', targetType: 'page',
    reason: 'chromium-request-outcome-unavailable' });
});


it('records startup traffic from the Playwright worker session and releases the observer on stop', async () => {
  const originalLogger = vi.fn();
  const connection = { _protocolLogger: originalLogger };
  const page = {
    url: pageUrl,
    _connection: { toImpl: () => ({
      delegate: { _mainFrameSession: { _client: { _sessionId: 'page', _connection: connection } } },
    }) },
  } as unknown as Page;
  const append = vi.fn();
  const trackError = vi.fn();
  const stop = captureChromiumNetwork(page, now, append, trackError);
  const receive = (sessionId: string, method: string, params: unknown) =>
    connection._protocolLogger('receive', { sessionId, method, params });
  const attach = (parent: string, sessionId: string, type: string) =>
    receive(parent, 'Target.attachedToTarget', { sessionId, targetInfo: { targetId: sessionId, type }, waitingForDebugger: true });
  const createSocket = (sessionId: string, requestId: string) =>
    receive(sessionId, 'Network.webSocketCreated', { requestId, url: 'wss://example.invalid/' + requestId });

  attach('page', 'iframe', 'iframe');
  attach('iframe', 'worker', 'worker');
  receive('worker', 'Network.requestWillBeSent', {
    requestId: 'icon', request: { url: pageUrl() + 'favicon.ico', method: 'GET' },
    wallTime: Date.parse(now()) / 1000, timestamp: 1, type: 'Fetch',
  });
  receive('worker', 'Network.responseReceived', { requestId: 'icon', response: { status: 200 }, type: 'Fetch' });
  receive('worker', 'Network.loadingFinished', { requestId: 'icon', timestamp: 2, encodedBodyLength: 12 });
  createSocket('worker', 'handshake');
  receive('worker', 'Network.webSocketHandshakeResponseReceived', {
    requestId: 'handshake', timestamp: 2, response: { status: 101 },
  });

  attach('another-page', 'another-worker', 'worker');
  createSocket('another-worker', 'unrelated');
  createSocket('worker', 'pending');
  receive('page', 'Target.detachedFromTarget', { sessionId: 'iframe' });
  createSocket('worker', 'late');

  await stop();
  expect(connection._protocolLogger).toBe(originalLogger);
  createSocket('page', 'after-stop');
  expect(originalLogger).toHaveBeenLastCalledWith('receive', expect.objectContaining({ sessionId: 'page' }));
  expect(trackError).not.toHaveBeenCalled();
  expect(append.mock.calls.flat()).toEqual([
    expect.objectContaining({ url: pageUrl() + 'favicon.ico', status: 200, responseBodySize: 12 }),
    expect.objectContaining({ url: 'wss://example.invalid/handshake', status: 101 }),
    expect.objectContaining({ url: 'wss://example.invalid/pending', interrupted: true }),
  ]);
});
