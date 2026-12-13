import type { ConsoleMessage, Page, Request, Response } from 'playwright';

import {
  NETWORK_REQUEST_EVENT_TYPE,
  type NetworkCapturePartialEvent,
  type NetworkRequestEvent,
} from '@probefn/contracts';
import { ArtifactStore } from '@probefn/storage';

import { captureChromiumNetwork } from './chromium-network.js';

export interface BrowserConsoleEvent {
  ts: string;
  source: 'browser';
  type: 'console';
  level: string;
  text: string;
  pageUrl: string;
  location?: {
    url: string;
    lineNumber: number;
    columnNumber: number;
  };
}

export interface BrowserPageErrorEvent {
  ts: string;
  source: 'browser';
  type: 'page-error';
  message: string;
  pageUrl: string;
  stack?: string;
}

export interface BrowserRequestFailedEvent {
  ts: string;
  source: 'browser';
  type: 'request-failed';
  url: string;
  method: string;
  resourceType: string;
  pageUrl: string;
  failureText?: string;
}

export interface BrowserResponseFailureEvent {
  ts: string;
  source: 'browser';
  type: 'response-failure';
  url: string;
  method: string;
  status: number;
  statusText: string;
  resourceType: string;
  pageUrl: string;
}

export type BrowserRuntimeEvent =
  | BrowserConsoleEvent
  | BrowserPageErrorEvent
  | BrowserRequestFailedEvent
  | BrowserResponseFailureEvent
  | NetworkRequestEvent
  | NetworkCapturePartialEvent;

interface PendingRequest {
  startedAt: string;
  startMark: number;
  status?: number;
}

export interface BrowserEventCapturePaths {
  consoleSinkPath: string;
  pageErrorSinkPath: string;
  networkSinkPath: string;
}

export interface BrowserEventCapture {
  sinkPaths: BrowserEventCapturePaths;
  flush(): Promise<void>;
  /** Stop collecting immediately, recording requests still in flight. */
  dispose(): Promise<void>;
}

export interface AttachEventCaptureOptions {
  page: Page;
  artifactStore: ArtifactStore;
  runId: string;
  now?: () => string;
}

export function attachBrowserEventCapture(
  options: AttachEventCaptureOptions,
): BrowserEventCapture {
  const now = options.now ?? (() => new Date().toISOString());
  const consoleSink = options.artifactStore.createEventSink(options.runId, 'console', 'events');
  const pageErrorSink = options.artifactStore.createEventSink(options.runId, 'page-errors', 'events');
  const networkSink = options.artifactStore.createEventSink(options.runId, 'network', 'events');
  const pendingRequests = new Map<Request, PendingRequest>();
  type Write = { completion: Promise<void>; failed: boolean; error?: unknown };
  const pendingWrites = new Set<Write>();
  const failedWrites = new Set<Write>();
  const trackWrite = (operation: () => Promise<unknown>): void => {
    let finish!: () => void;
    const record: Write = { failed: false, completion: new Promise<void>(resolve => { finish = resolve; }) };
    pendingWrites.add(record);
    const settle = (failed: boolean, error?: unknown) => {
      record.failed = failed; record.error = error;
      if (failed) failedWrites.add(record);
      pendingWrites.delete(record);
      finish();
    };
    try { Promise.resolve(operation()).then(() => settle(false), error => settle(true, error)); }
    catch (error) { settle(true, error); }
  };

  const stopChromiumCapture = options.page.context().browser()?.browserType().name() === 'chromium'
    ? captureChromiumNetwork(options.page, now, event => trackWrite(() => networkSink.append(event)),
      error => trackWrite(() => Promise.reject(error)))
    : undefined;

  const consoleHandler = (message: ConsoleMessage): void => {
    const event = toConsoleEvent(now(), options.page, message);
    if (shouldPersistConsoleEvent(event)) {
      trackWrite(() => consoleSink.append(event));
    }
  };

  const pageErrorHandler = (error: Error): void => {
    trackWrite(() => pageErrorSink.append(toPageErrorEvent(now(), options.page, error)));
  };

  const requestHandler = (request: Request): void => {
    pendingRequests.set(request, { startedAt: now(), startMark: performance.now() });
  };

  const recordRequest = (request: Request, failureText?: string, interrupted = false): void => {
    const start = pendingRequests.get(request);
    if (!start) return;
    pendingRequests.delete(request);
    trackWrite(async () => {
      const fields = getNetworkRequestFields(now(), options.page, request, start);
      const { status } = start;
      // Playwright may wait for body size metadata, which requires a completed response.
      const sizes = failureText === undefined && status !== undefined
        ? await request.sizes().catch(() => undefined)
        : undefined;
      const size = sizes?.responseBodySize;
      const event: NetworkRequestEvent = {
        ...fields,
        ...(size !== undefined && Number.isSafeInteger(size) && size >= 0 ? { responseBodySize: size } : {}),
        ...(failureText !== undefined || status === undefined
          ? {
              failureText: failureText ?? 'Response unavailable after request completion',
              ...(status !== undefined ? { status } : {}),
              ...(interrupted ? { interrupted: true } : {}),
            }
          : { status }),
      };
      await networkSink.append(event);
    });
  };

  const requestFinishedHandler = (request: Request): void => recordRequest(request);

  const requestFailedHandler = (request: Request): void => {
    trackWrite(() => networkSink.append(toRequestFailedEvent(now(), options.page, request)));
    recordRequest(request, request.failure()?.errorText || 'Request failed');
  };

  const responseHandler = (response: Response): void => {
    const status = response.status();
    const start = pendingRequests.get(response.request());
    if (start) start.status = status;
    if (status >= 400) {
      trackWrite(() => networkSink.append(toResponseFailureEvent(now(), options.page, response)));
    }
  };

  let disposal: Promise<void> | undefined;
  const dispose = (): Promise<void> => {
    if (disposal) return disposal;
    options.page.off('console', consoleHandler);
    options.page.off('pageerror', pageErrorHandler);
    options.page.off('request', requestHandler);
    options.page.off('requestfinished', requestFinishedHandler);
    options.page.off('requestfailed', requestFailedHandler);
    options.page.off('response', responseHandler);
    options.page.off('close', dispose);
    for (const request of pendingRequests.keys()) {
      recordRequest(request, 'Page capture ended before the request completed', true);
    }
    disposal = stopChromiumCapture?.() ?? Promise.resolve();
    // Page close listeners cannot await a promise. Explicit disposal can still observe any error.
    void disposal.catch(() => undefined);
    return disposal;
  };

  options.page.on('console', consoleHandler);
  options.page.on('pageerror', pageErrorHandler);
  options.page.on('request', requestHandler);
  options.page.on('requestfinished', requestFinishedHandler);
  options.page.on('requestfailed', requestFailedHandler);
  options.page.on('response', responseHandler);
  options.page.on('close', dispose);

  return {
    sinkPaths: {
      consoleSinkPath: consoleSink.getCurrentRelativePath(),
      pageErrorSinkPath: pageErrorSink.getCurrentRelativePath(),
      networkSinkPath: networkSink.getCurrentRelativePath(),
    },
    async flush(): Promise<void> {
      const records = new Set([...failedWrites, ...pendingWrites]);
      await Promise.all([...records].map(record => record.completion));
      const failures = [...records].filter(record => record.failed);
      for (const record of failures) failedWrites.delete(record);
      if (failures.length) throw new AggregateError(failures.map(record => record.error), 'Browser event persistence failed');
    },
    dispose,
  };
}

function getNetworkRequestFields(ts: string, page: Page, request: Request, start: PendingRequest) {
  const { startTime, responseEnd } = request.timing();
  const redirectedFrom = request.redirectedFrom();
  return {
    ts,
    source: 'browser',
    type: NETWORK_REQUEST_EVENT_TYPE,
    url: request.url(),
    method: request.method(),
    resourceType: request.resourceType(),
    pageUrl: page.url(),
    // Playwright may have no timing data if the request ends before receiving a response.
    startedAt: startTime > 0 ? new Date(startTime).toISOString() : start.startedAt,
    durationMs: responseEnd >= 0 ? responseEnd : performance.now() - start.startMark,
    ...(redirectedFrom ? { redirectedFromUrl: redirectedFrom.url() } : {}),
  } as const;
}

function toConsoleEvent(
  ts: string,
  page: Page,
  message: ConsoleMessage,
): BrowserConsoleEvent {
  const location = message.location();
  return {
    ts,
    source: 'browser',
    type: 'console',
    level: message.type(),
    text: message.text(),
    pageUrl: page.url(),
    ...(location.url
      ? {
          location: {
            url: location.url,
            lineNumber: location.lineNumber,
            columnNumber: location.columnNumber,
          },
        }
      : {}),
  };
}

function shouldPersistConsoleEvent(event: BrowserConsoleEvent): boolean {
  return !/^Failed to load resource:/i.test(event.text);
}

function toPageErrorEvent(
  ts: string,
  page: Page,
  error: Error,
): BrowserPageErrorEvent {
  return {
    ts,
    source: 'browser',
    type: 'page-error',
    message: error.message,
    pageUrl: page.url(),
    ...(error.stack ? { stack: error.stack } : {}),
  };
}

function toRequestFailedEvent(
  ts: string,
  page: Page,
  request: Request,
): BrowserRequestFailedEvent {
  const failure = request.failure();
  return {
    ts,
    source: 'browser',
    type: 'request-failed',
    url: request.url(),
    method: request.method(),
    resourceType: request.resourceType(),
    pageUrl: page.url(),
    ...(failure?.errorText ? { failureText: failure.errorText } : {}),
  };
}

function toResponseFailureEvent(
  ts: string,
  page: Page,
  response: Response,
): BrowserResponseFailureEvent {
  return {
    ts,
    source: 'browser',
    type: 'response-failure',
    url: response.url(),
    method: response.request().method(),
    status: response.status(),
    statusText: response.statusText(),
    resourceType: response.request().resourceType(),
    pageUrl: page.url(),
  };
}
