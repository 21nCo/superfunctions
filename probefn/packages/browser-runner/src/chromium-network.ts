import { EventEmitter } from 'node:events';
import type { CDPSession, Page } from 'playwright';

import {
  NETWORK_CAPTURE_PARTIAL_EVENT_TYPE,
  NETWORK_REQUEST_EVENT_TYPE,
  type NetworkCapturePartialEvent,
  type NetworkRequestEvent,
} from '@probefn/contracts';

import { observePlaywrightChromium, type PlaywrightProtocolListener } from './playwright-chromium-protocol.js';

const NETWORK_EVIDENCE_GRACE_MS = 250;

interface PendingRequest {
  url: string;
  method: string;
  resourceType: string;
  redirectedFromUrl?: string;
  startedAt: string;
  startMark: number;
  timestamp?: number;
  status?: number;
}

interface Completion {
  timestamp?: number;
  completionMark?: number;
  responseBodySize?: number | undefined;
  failureText?: string;
  interrupted?: true;
}

type EventName =
  | 'Network.requestWillBeSent' | 'Network.responseReceived' | 'Network.loadingFinished' | 'Network.loadingFailed'
  | 'Network.responseReceivedExtraInfo'
  | 'Network.webSocketCreated' | 'Network.webSocketWillSendHandshakeRequest'
  | 'Network.webSocketHandshakeResponseReceived' | 'Network.webSocketFrameError' | 'Network.webSocketClosed'
  | 'Inspector.workerScriptLoaded'
  | 'Target.attachedToTarget' | 'Target.detachedFromTarget';
// Extract the protocol types from Playwright's public session interface.
declare const cdp: CDPSession;
type EventPayload<Name extends EventName> = Parameters<Parameters<typeof cdp.addListener<Name>>[1]>[0];

interface TargetTransport {
  targetType: string;
  on<Name extends EventName>(event: Name, listener: (payload: EventPayload<Name>) => void): void;
}

interface PendingFavicon extends PendingRequest {
  documentFrameId?: string;
  cancelWorkerLoad?: () => void;
  expectsWireStatus?: boolean;
  wire: WireResponses;
}

interface WireResponses {
  codes: (number | undefined)[];
  hops: { expectsWireStatus: boolean; write(status: number | undefined): void }[];
  indexes: Set<Map<string, WireResponses>>;
  captured?: true;
}

function writeReadyHops(wire: WireResponses, flush = false): void {
  // The protocol reuses the request ID for redirects. Only the hops flagged
  // as having extra info consume a code from the ordered stream.
  while (wire.hops.length) {
    const hop = wire.hops[0]!;
    if (hop.expectsWireStatus && !wire.codes.length && !flush) return;
    wire.hops.shift();
    hop.write(hop.expectsWireStatus ? wire.codes.shift() : undefined);
  }
}

interface TargetRequests {
  wireResponses: Map<string, WireResponses>;
  stop(): void;
  matchFavicon(requestId: string, matches: (request: PendingFavicon) => boolean, take: boolean): PendingFavicon | undefined;
}

type TargetInfo = EventPayload<'Target.attachedToTarget'>['targetInfo'];
interface ChildRequestSource {
  requests: TargetRequests;
  targetInfo: Pick<TargetInfo, 'targetId' | 'type'>;
}

export function captureTargetRequests(
  transport: TargetTransport,
  pageUrl: () => string,
  now: () => string,
  append: (event: NetworkRequestEvent | NetworkCapturePartialEvent) => void,
  parent?: ChildRequestSource,
): TargetRequests {
  const favicons = new Map<string, PendingFavicon>();
  const handshakes = new Map<string, PendingRequest>();
  // Chromium routes dedicated worker wire responses through its owning frame.
  const workerParent = parent?.targetInfo.type === 'worker' ? parent.requests : undefined;
  const wireResponses = workerParent?.wireResponses ?? new Map<string, WireResponses>();
  const deferredCompletions = new Set<() => void>();
  const workerId = parent?.targetInfo.type === 'worker' ? parent.targetInfo.targetId : undefined;
  let flushWorkerLoad: (() => void) | undefined;
  let stopped = false;

  const wireFor = (requestId: string): WireResponses => {
    const existing = wireResponses.get(requestId);
    if (existing) return existing;
    const wire: WireResponses = { codes: [], hops: [], indexes: new Set([wireResponses]) };
    wireResponses.set(requestId, wire);
    return wire;
  };

  const forgetWire = (requestId: string, wire: WireResponses): void => {
    for (const index of wire.indexes) {
      if (index.get(requestId) === wire) index.delete(requestId);
    }
  };

  const findFavicon = (
    requestId: string,
    { expectedUrl, take = true }: { expectedUrl?: string; take?: boolean } = {},
  ): PendingFavicon | undefined => {
    const local = favicons.get(requestId);
    if (local || stopped || !parent) return local;
    const { targetId, type } = parent.targetInfo;
    const matched = parent.requests.matchFavicon(requestId, request => {
      if (expectedUrl !== undefined && request.url !== expectedUrl) return false;
      // Chromium uses the frame ID for the iframe target and the worker target ID for its main script request.
      return (type === 'iframe' && request.documentFrameId === targetId)
        || (type === 'worker' && requestId === targetId && request.resourceType === 'script');
    }, take);
    if (matched && take) {
      const localWire = wireResponses.get(requestId);
      if (localWire && localWire !== matched.wire) matched.wire.codes.push(...localWire.codes);
      matched.wire.indexes.add(wireResponses);
      wireResponses.set(requestId, matched.wire);
      favicons.set(requestId, matched);
    }
    return matched;
  };

  const finish = (request: PendingRequest, result: Completion): void => {
    const { url, method, resourceType, redirectedFromUrl, startedAt, startMark, timestamp, status } = request;
    const { failureText, responseBodySize, interrupted } = result;
    const durationMs = timestamp !== undefined && result.timestamp !== undefined
      ? Math.max(0, (result.timestamp - timestamp) * 1000)
      : Math.max(0, (result.completionMark ?? performance.now()) - startMark);
    append({
      ts: now(), source: 'browser', type: NETWORK_REQUEST_EVENT_TYPE, captureSource: 'chromium-cdp',
      url, method, resourceType, pageUrl: pageUrl(), startedAt, durationMs,
      ...(redirectedFromUrl === undefined ? {} : { redirectedFromUrl }),
      ...(responseBodySize !== undefined && Number.isSafeInteger(responseBodySize) && responseBodySize >= 0
        ? { responseBodySize } : {}),
      ...(failureText !== undefined
        ? { failureText, ...(status === undefined ? {} : { status }), ...(interrupted ? { interrupted } : {}) }
        : status === undefined ? { outcomeUnavailable: true } : { status }),
    });
    if (status === undefined && failureText === undefined) {
      append({
        ts: now(), source: 'browser', type: NETWORK_CAPTURE_PARTIAL_EVENT_TYPE,
        reason: 'chromium-request-outcome-unavailable', targetType: transport.targetType,
      });
    }
  };

  const finishHandshake = (requestId: string, result: Completion): void => {
    const request = handshakes.get(requestId);
    if (!request) return;
    handshakes.delete(requestId);
    finish(request, result);
  };

  const finishFavicon = (
    requestId: string, result: Completion, { fromNetwork = false, blocked = false } = {},
  ): void => {
    const request = favicons.get(requestId);
    if (!request) {
      const wire = wireResponses.get(requestId);
      if (wire && !wire.captured) forgetWire(requestId, wire);
      return;
    }
    favicons.delete(requestId);
    request.cancelWorkerLoad?.();
    const { wire } = request;
    const flush = () => writeReadyHops(wire, true);
    let timer: ReturnType<typeof setTimeout> | undefined;
    wire.hops.push({
      expectsWireStatus: request.expectsWireStatus ?? (blocked || wire.codes.length > 0),
      write(status) {
        clearTimeout(timer);
        deferredCompletions.delete(flush);
        forgetWire(requestId, wire);
        if (status !== undefined) request.status = status;
        finish(request, result);
      },
    });
    writeReadyHops(wire, !fromNetwork);
    if (wire.hops.length) {
      // A known wire response can arrive after the renderer's completion.
      deferredCompletions.add(flush);
      timer = setTimeout(flush, NETWORK_EVIDENCE_GRACE_MS);
      timer.unref();
    }
  };

  transport.on('Network.requestWillBeSent', ({
    requestId, request, wallTime, timestamp, type, redirectResponse, redirectHasExtraInfo, loaderId, frameId,
  }) => {
    if (stopped || request.url.startsWith('data:')) return;
    const previous = findFavicon(requestId, { expectedUrl: redirectResponse?.url ?? request.url });
    if (previous && !redirectResponse) return;
    if (redirectResponse && (previous || redirectHasExtraInfo)) {
      const responseStatus = redirectResponse.status;
      const wire = wireFor(requestId);
      wire.hops.push({
        expectsWireStatus: !!redirectHasExtraInfo,
        write(status) {
          if (!previous) return;
          previous.status = status ?? responseStatus;
          finish(previous, { timestamp });
        },
      });
      writeReadyHops(wire);
    }
    // Match Playwright's suppression rule for this hop and all its successors.
    if (!previous && !request.url.endsWith('/favicon.ico')) return;
    const wire = wireFor(requestId);
    wire.captured = true;
    const redirectedFromUrl = previous?.url ?? redirectResponse?.url;
    const documentFrameId = (type === 'Document' && requestId === loaderId ? frameId : undefined)
      ?? previous?.documentFrameId;
    favicons.set(requestId, {
      url: request.url, method: request.method, resourceType: type?.toLowerCase() ?? previous?.resourceType ?? 'other',
      startedAt: new Date(wallTime * 1000).toISOString(), startMark: performance.now(), timestamp, wire,
      ...(redirectedFromUrl === undefined ? {} : { redirectedFromUrl }),
      ...(documentFrameId === undefined ? {} : { documentFrameId }),
      // A redirect delivered after the Inspector signal still belongs to the same worker load.
      ...(previous?.cancelWorkerLoad ? { cancelWorkerLoad: previous.cancelWorkerLoad } : {}),
    });
  });
  transport.on('Network.responseReceivedExtraInfo', ({ requestId, statusCode }) => {
    if (stopped) return;
    const wire = wireFor(requestId);
    wire.codes.push(Number.isSafeInteger(statusCode) && statusCode >= 100 && statusCode <= 599 ? statusCode : undefined);
    writeReadyHops(wire);
  });
  transport.on('Network.responseReceived', ({ requestId, response, type, hasExtraInfo }) => {
    const request = findFavicon(requestId);
    if (request) {
      request.status = response.status;
      request.resourceType = type.toLowerCase();
      if (hasExtraInfo !== undefined) request.expectsWireStatus = hasExtraInfo;
    }
  });
  transport.on('Network.loadingFinished', ({ requestId, timestamp, encodedBodyLength }) => {
    if (stopped) return;
    findFavicon(requestId);
    finishFavicon(requestId, { timestamp, responseBodySize: encodedBodyLength }, { fromNetwork: true });
  });
  transport.on('Network.loadingFailed', ({ requestId, timestamp, errorText, corsErrorStatus, blockedReason }) => {
    if (stopped) return;
    findFavicon(requestId);
    finishFavicon(requestId, { timestamp, failureText: errorText || 'Request failed' }, {
      fromNetwork: true, blocked: corsErrorStatus !== undefined || blockedReason !== undefined,
    });
  });
  if (workerId !== undefined) {
    transport.on('Inspector.workerScriptLoaded', () => {
      if (stopped || flushWorkerLoad) return;
      // Inspector and Network can arrive in either order. Let Network keep ownership during the grace period.
      const request = findFavicon(workerId, { take: false });
      if (!request) return;
      const completionMark = performance.now();
      const flush = () => {
        if (findFavicon(workerId)?.cancelWorkerLoad === cancel) finishFavicon(workerId, { completionMark });
      };
      const timer = setTimeout(flush, NETWORK_EVIDENCE_GRACE_MS);
      timer.unref();
      const cancel = () => {
        clearTimeout(timer);
        flushWorkerLoad = undefined;
      };
      request.cancelWorkerLoad = cancel;
      flushWorkerLoad = flush;
    });
  }

  transport.on('Network.webSocketCreated', ({ requestId, url }) => {
    if (stopped) return;
    handshakes.set(requestId, {
      url, method: 'GET', resourceType: 'websocket', startedAt: now(), startMark: performance.now(),
    });
  });
  transport.on('Network.webSocketWillSendHandshakeRequest', ({ requestId, timestamp, wallTime }) => {
    const request = handshakes.get(requestId);
    if (!request || request.timestamp !== undefined) return;
    // Use Chromium's send clocks. Keep an observation mark for teardown without a CDP timestamp.
    request.startedAt = new Date(wallTime * 1000).toISOString();
    request.timestamp = timestamp;
    request.startMark = performance.now();
  });
  transport.on('Network.webSocketHandshakeResponseReceived', ({ requestId, timestamp, response }) => {
    const request = handshakes.get(requestId);
    if (!request) return;
    request.status = response.status;
    finishHandshake(requestId, response.status === 101
      ? { timestamp }
      : { timestamp, failureText: `WebSocket handshake returned HTTP ${response.status}` });
  });
  transport.on('Network.webSocketFrameError', ({ requestId, timestamp, errorMessage }) => {
    const request = handshakes.get(requestId);
    if (!request) return;
    // Chromium may supply a rejection status in the error instead of a handshake response event.
    const rejection = /\bUnexpected response code: (\d{3})\b/.exec(errorMessage);
    if (rejection) request.status = Number(rejection[1]);
    finishHandshake(requestId, { timestamp, failureText: errorMessage || 'WebSocket handshake failed' });
  });
  transport.on('Network.webSocketClosed', ({ requestId, timestamp }) => {
    finishHandshake(requestId, { timestamp, failureText: 'WebSocket closed before the handshake completed' });
  });
  return {
    wireResponses,
    matchFavicon(requestId, matches, take) {
      const request = favicons.get(requestId);
      if (!request || !matches(request)) return undefined;
      if (take) favicons.delete(requestId);
      return request;
    },
    stop() {
      if (stopped) return;
      flushWorkerLoad?.();
      stopped = true;
      for (const flush of deferredCompletions) flush();
      for (const id of favicons.keys()) {
        finishFavicon(id, { interrupted: true, failureText: 'Page capture ended before the request completed' });
      }
      if (!workerParent) wireResponses.clear();
      for (const id of handshakes.keys()) {
        finishHandshake(id, { interrupted: true, failureText: 'Page capture ended before the WebSocket handshake completed' });
      }
    },
  };
}

interface CapturedTarget {
  events: EventEmitter;
  requests: TargetRequests;
  children: Set<string>;
  targetType: string;
  setupCommands: Map<number, string>;
  coverageIncomplete?: true;
}

export function captureChromiumNetwork(
  page: Page,
  now: () => string,
  append: (event: NetworkRequestEvent | NetworkCapturePartialEvent) => void,
  trackError: (error: unknown) => void,
): () => Promise<void> {
  const targets = new Map<string, CapturedTarget>();
  const addTarget = (id: string, targetType: string, parent?: ChildRequestSource): CapturedTarget => {
    const events = new EventEmitter();
    const requests = captureTargetRequests({ targetType, on: events.on.bind(events) }, () => page.url(), now, append, parent);
    const target = { events, requests, children: new Set<string>(), targetType, setupCommands: new Map<number, string>() };
    targets.set(id, target);
    return target;
  };
  const closeTarget = (id: string): void => {
    const target = targets.get(id);
    if (!target) return;
    for (const child of target.children) closeTarget(child);
    target.requests.stop();
    targets.delete(id);
  };
  const markPartial = (target: CapturedTarget, reason: NetworkCapturePartialEvent['reason']) => {
    if (target.coverageIncomplete) return;
    target.coverageIncomplete = true;
    append({ ts: now(), source: 'browser', type: NETWORK_CAPTURE_PARTIAL_EVENT_TYPE, reason, targetType: target.targetType });
  };

  const onMessage: PlaywrightProtocolListener = (direction, message) => {
    const target = message.sessionId === undefined ? undefined : targets.get(message.sessionId);
    if (!target) return;
    if (direction === 'send') {
      if (message.id !== undefined && (message.method === 'Network.enable' || message.method === 'Target.setAutoAttach')) {
        target.setupCommands.set(message.id, message.method);
      }
      return;
    }
    if (message.id !== undefined) {
      const command = target.setupCommands.get(message.id);
      target.setupCommands.delete(message.id);
      if (command && message.error) {
        markPartial(target, 'chromium-target-setup-failed');
        trackError(new Error(`Chromium ${target.targetType} ${command} failed`));
      }
      return;
    }
    if (message.method === 'Target.attachedToTarget') {
      const { sessionId, targetInfo, waitingForDebugger } = message.params as EventPayload<'Target.attachedToTarget'>;
      if (targetInfo.type !== 'iframe' && targetInfo.type !== 'worker') return;
      target.children.add(sessionId);
      const child = addTarget(sessionId, targetInfo.type, { requests: target.requests, targetInfo });
      if (!waitingForDebugger) markPartial(child, 'chromium-target-already-running');
    } else if (message.method === 'Target.detachedFromTarget') {
      const { sessionId } = message.params as EventPayload<'Target.detachedFromTarget'>;
      const child = targets.get(sessionId);
      if (child?.setupCommands.size) markPartial(child, 'chromium-target-detached-during-setup');
      closeTarget(sessionId);
      target.children.delete(sessionId);
    } else if (message.method && target.events.listenerCount(message.method)) {
      target.events.emit(message.method, message.params);
    }
  };

  // Playwright enables Network before resuming its targets. A secondary CDP
  // session can miss startup traffic because the resume releases every session.
  let subscription: ReturnType<typeof observePlaywrightChromium> | undefined;
  try {
    subscription = observePlaywrightChromium(page, (direction, message) => {
      try {
        onMessage(direction, message);
      } catch (error) {
        // An observer error must never interrupt Playwright's protocol dispatch.
        trackError(error);
      }
    });
    addTarget(subscription.pageSessionId, 'page');
  } catch (error) {
    append({ ts: now(), source: 'browser', type: NETWORK_CAPTURE_PARTIAL_EVENT_TYPE,
      reason: 'chromium-target-setup-failed', targetType: 'page' });
    trackError(error);
  }

  return async () => {
    if (!subscription) return;
    subscription.dispose();
    closeTarget(subscription.pageSessionId);
  };
}
