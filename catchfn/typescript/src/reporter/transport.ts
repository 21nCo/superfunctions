import { BrowserClient, BrowserDeliveryDiscardedError, BrowserDeliveryRejectedError } from "@watchfn/browser";
import { redactUrl } from "../index.js";
import { MAX_ENTRY_BYTES, truncateToBytes } from "../utils/serialization.js";
import { UnknownDeliveryOutcomeError } from "./delivery-error.js";
import type { WatchBugReportClient, WatchBugReportEvent, WatchEndpointConfig } from "./types.js";

export type Receipt = Awaited<ReturnType<WatchBugReportClient["capture"]>>;

/** Why a send failed, and what resends exactly that report. */
export class SendFailure extends Error {
  constructor(readonly reason: unknown, readonly resend: () => Promise<Receipt>) {
    super("Bug report was not sent");
  }
}

export interface Transport extends Pick<WatchBugReportClient, "flush" | "readBugIssueStatus"> {
  /** Rejects with a {@link SendFailure}. */
  send(event: WatchBugReportEvent): Promise<Receipt>;
  /** Exact matches for this transport's own requests in the network collector. */
  blockUrls?: readonly RegExp[];
}

/** The report left the queue without being stored, or that is unknown: resending it cannot be trusted to succeed. */
export function isTerminal(reason: unknown): boolean {
  return reason instanceof BrowserDeliveryRejectedError || reason instanceof BrowserDeliveryDiscardedError || reason instanceof UnknownDeliveryOutcomeError;
}

export function clientTransport(client: WatchBugReportClient): Transport {
  const send = async (event: WatchBugReportEvent): Promise<Receipt> => {
    try {
      // A copy each time: a client that changes its argument cannot change what a retry sends.
      return await client.capture(JSON.parse(JSON.stringify(event)) as WatchBugReportEvent);
    } catch (reason) {
      throw new SendFailure(reason, () => send(event));
    }
  };
  return { send, flush: client.flush?.bind(client), readBugIssueStatus: client.readBugIssueStatus?.bind(client) };
}

function blockUrl(url: string): RegExp {
  const captured = truncateToBytes(redactUrl(url), MAX_ENTRY_BYTES) ?? "";
  return new RegExp(`^${captured.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`);
}

function resolveEndpoint(endpoint: string): string {
  const documentBase = typeof document === "undefined" ? undefined : document.baseURI;
  const locationUrl = typeof location === "undefined" ? undefined : location.href;
  try {
    return new URL(endpoint, documentBase ?? locationUrl).href;
  } catch {
    return endpoint;
  }
}

function statusUrl({ endpoint, issueStatusEndpoint }: Pick<WatchEndpointConfig, "endpoint" | "issueStatusEndpoint">): string | undefined {
  try {
    const url = new URL(issueStatusEndpoint ?? endpoint, typeof location === "undefined" ? undefined : location.href);
    if (issueStatusEndpoint) return url.href;
    // Match BrowserClient's status route relative to the current page.
    if (url.pathname.endsWith("/ingest") && !url.search && !url.hash) {
      url.pathname = `${url.pathname.slice(0, -"/ingest".length)}/issues/status`;
      return url.href;
    }
  } catch {
    // Let BrowserClient report invalid endpoint configuration.
  }
  return undefined;
}

export function endpointTransport(config: WatchEndpointConfig, appName: string): Transport {
  const endpoint = resolveEndpoint(config.endpoint);
  const issueStatusEndpoint = config.issueStatusEndpoint === undefined ? undefined : resolveEndpoint(config.issueStatusEndpoint);
  const blockUrls = [blockUrl(endpoint)];
  const client = new BrowserClient({
    ...config,
    endpoint,
    issueStatusEndpoint,
    projectId: config.projectId ?? appName,
    autoTrack: false,
    sampleRate: 1,
  });
  const send = async (event: WatchBugReportEvent): Promise<Receipt> => {
    const before = client.pendingCount;
    const delivery = client.capture({ ...event });
    // capture() queues before it first waits. A queued report only needs a flush;
    // capturing it again would send it twice. One the full queue refused needs a capture.
    const queued = client.pendingCount > before;
    try {
      await delivery;
    } catch (reason) {
      // A report waiting in the queue cannot tell whether a permanent refusal was its own.
      const refusedBefore = client.rejectedCount;
      const flushQueued = async () => {
        try {
          await client.flush();
        } finally {
          // eslint-disable-next-line no-unsafe-finally
          if (client.rejectedCount !== refusedBefore) throw new UnknownDeliveryOutcomeError();
        }
      };
      const retryAdmission = async () => {
        try {
          await client.flush();
        } catch (error) {
          // A refusal of an older event frees space and says nothing about this one.
          if (!(error instanceof BrowserDeliveryRejectedError)) throw error;
        }
        return send(event);
      };
      throw new SendFailure(reason, queued ? flushQueued : retryAdmission);
    }
  };
  return {
    send,
    flush: () => client.flush(),
    blockUrls,
    async readBugIssueStatus(reference, options) {
      const url = statusUrl({ endpoint, issueStatusEndpoint });
      if (!url) return client.readBugIssueStatus(reference, options);
      const block = blockUrl(url);
      blockUrls.push(block);
      try {
        return await client.readBugIssueStatus(reference, options);
      } finally {
        blockUrls.splice(blockUrls.indexOf(block), 1);
      }
    },
  };
}
