import { EmailProviderError } from 'sendfn/errors';
import {
  PROVIDER_LIST_REQUEST,
  readErrorField,
  type EmailFailureClass,
  type EmailProvider,
  type EmailSendAttempt,
  type SendEmailRequest,
  type SendEmailResponse,
} from './provider';

export interface EmailProviderSelection {
  emailProvider?: EmailProvider;
  /**
   * Providers in the order they are tried. Mutually exclusive with `emailProvider`.
   *
   * With a list, metadata is copied as JSON when the send starts, so providers and
   * the result see a `Date` as text. Metadata that cannot be written as JSON is
   * passed on as it is.
   *
   * With a list, a Resend redirect is not followed and is `uncertain`: the send ends there
   * and is not repeated, unless `failoverOnUncertain` lets the next provider try.
   */
  emailProviders?: readonly EmailProvider[];
}

export interface EmailFailoverOptions {
  /**
   * Also try the next provider when a provider may already have accepted the
   * message (for example a timeout after the request was sent). The recipient
   * can then receive the message twice. Default `false`.
   *
   * Workers `fetch` reports a refused connection and a connection lost after
   * sending with the same error, so there both are uncertain.
   */
  failoverOnUncertain?: boolean;
}

/** Same-provider retries of a failure the provider called retryable, before the next provider is tried. */
export interface EmailRetryOptions {
  /** Tries per provider. Default 1. */
  retryAttempts?: number;
  /** Milliseconds between two tries. Default 0. */
  retryDelay?: number;
}

export interface EmailFailoverSendOptions {
  /** Key for a request without one, so a provider that supports keys sends a retried message once. */
  retryKey?: string;
  /**
   * Asked after each failed provider: whether an earlier or parallel send of the
   * same message may have been accepted. The failure is then `uncertain`.
   */
  mayHaveSent?(): boolean;
  /** Runs before the next provider is tried; when it throws, nothing more is sent. */
  beforeFailover?(failover: EmailFailoverStep): Promise<void>;
}

export interface EmailFailoverStep {
  /** Every provider tried so far, in order; the last one just failed. */
  attempts: readonly EmailSendAttempt[];
  next: EmailProvider;
}

export interface EmailFailoverResult {
  /** The provider that sent the message. */
  provider: EmailProvider;
  response: SendEmailResponse;
  /** The message that was sent, unaffected by later changes to the caller's request. */
  request: SendEmailRequest;
  /** Every provider tried, in order; the last one sent the message. */
  attempts: EmailSendAttempt[];
}

export interface EmailFailoverRunner {
  send(request: SendEmailRequest, options?: EmailFailoverSendOptions): Promise<EmailFailoverResult>;
  close(): Promise<void>;
}

interface AttemptFailure {
  failureClass: EmailFailureClass;
  message: string;
  code?: string;
  retryable: boolean;
  cause?: unknown;
}

type AttemptResult = { response: SendEmailResponse } | { failure: AttemptFailure };

/** Checks the provider settings and returns a copy of the ordered list, or `undefined` when no list is set. */
export function resolveEmailProviderList(selection: EmailProviderSelection): EmailProvider[] | undefined {
  const { emailProviders } = selection;
  if (emailProviders === undefined) return undefined;
  if (selection.emailProvider !== undefined) {
    throw new Error('Set either emailProvider or emailProviders, not both.');
  }
  if (!Array.isArray(emailProviders) || emailProviders.length === 0) {
    throw new Error('emailProviders must list at least one email provider.');
  }
  return [...emailProviders];
}

/**
 * Sends through the first provider that works. Only a failure the provider
 * classed as `failover` (or `uncertain`, when opted in) or a failed
 * `initialize()` moves on to the next one.
 */
export function createEmailFailoverRunner(
  providers: readonly EmailProvider[],
  options: EmailFailoverOptions & EmailRetryOptions = {},
): EmailFailoverRunner {
  const failoverOnUncertain = options.failoverOnUncertain === true;
  const maxTries = Math.max(1, options.retryAttempts ?? 1) || 1; // NaN would never end the retries.
  const retryDelay = Math.max(0, options.retryDelay ?? 0);
  const initializations = new Map<EmailProvider, Promise<void>>();
  const activeSends = new Set<Promise<EmailFailoverResult>>();

  function initialize(provider: EmailProvider): Promise<void> {
    let initialization = initializations.get(provider);
    if (!initialization) {
      initialization = (async () => provider.initialize())();
      initializations.set(provider, initialization);
      // A failed initialization is tried again on the next send.
      initialization.catch(() => initializations.delete(provider));
    }
    return initialization;
  }

  async function attempt(
    provider: EmailProvider,
    request: SendEmailRequest,
    retryKey: string | undefined,
  ): Promise<AttemptResult> {
    try {
      await initialize(provider);
    } catch (error) {
      // Nothing was sent yet, so the next provider cannot duplicate the message.
      return { failure: thrownFailure(error, 'failover', 'SENDFN_EMAIL_PROVIDER_INITIALIZE_FAILED') };
    }
    const keyed = provider.capabilities.supportsIdempotency
      ? { ...request, idempotencyKey: request.idempotencyKey ?? retryKey }
      : request;
    let uncertain = false;
    for (let tries = 1; ; tries += 1) {
      const result = await sendOnce(provider, keyed);
      if ('response' in result) return result;
      uncertain ||= result.failure.failureClass === 'uncertain';
      // Without key support, a retry of a message that may have been accepted could deliver it twice.
      const unsafe = uncertain && !provider.capabilities.supportsIdempotency;
      if (!result.failure.retryable || unsafe || tries >= maxTries) {
        // One try that may have been accepted is enough, whatever the later tries said.
        return { failure: uncertain ? { ...result.failure, failureClass: 'uncertain' } : result.failure };
      }
      await new Promise((resolve) => setTimeout(resolve, retryDelay));
    }
  }

  async function sendOnce(provider: EmailProvider, request: SendEmailRequest): Promise<AttemptResult> {
    try {
      // A copy per try: a provider that edits its request cannot change the next message.
      const response = await provider.sendEmail(
        Object.assign(copyRequest(request), { [PROVIDER_LIST_REQUEST]: true }),
      );
      // Read once: an untrusted response could answer differently the second time.
      const success: unknown = response.success;
      return success === true ? { response } : { failure: responseFailure(response, success) };
    } catch (error) {
      return { failure: thrownFailure(error, 'never') };
    }
  }

  async function sendInOrder(
    request: SendEmailRequest,
    { retryKey, mayHaveSent, beforeFailover }: EmailFailoverSendOptions,
  ): Promise<EmailFailoverResult> {
    const attempts: EmailSendAttempt[] = [];
    let failure: AttemptFailure | undefined;

    for (const [index, provider] of providers.entries()) {
      const result = await attempt(provider, request, retryKey);
      if ('response' in result) {
        attempts.push({ provider: provider.name, outcome: 'sent' });
        return { provider, response: result.response, request, attempts };
      }

      failure = result.failure;
      if (mayHaveSent?.()) failure = { ...failure, failureClass: 'uncertain' };
      attempts.push({
        provider: provider.name,
        outcome: failure.failureClass,
        ...(failure.code ? { errorCode: failure.code } : {}),
      });
      const tryNext = failure.failureClass === 'failover' ||
        (failure.failureClass === 'uncertain' && failoverOnUncertain);
      const next = providers[index + 1];
      if (!tryNext || !next) break;
      await beforeFailover?.({ attempts: [...attempts], next });
    }

    throw new EmailProviderError(failure?.message ?? DEFAULT_FAILURE_MESSAGE, {
      ...(failure?.code ? { code: failure.code } : {}),
      // Repeating an uncertain send could deliver the message twice.
      retryable: failure?.retryable === true && !attempts.some(({ outcome }) => outcome === 'uncertain'),
      cause: failure?.cause,
      attempts,
    });
  }

  return {
    async send(request, sendOptions = {}) {
      // Copied before the first await, so the caller cannot change a message that was already checked.
      const sending = sendInOrder(copyRequest(request), sendOptions);
      activeSends.add(sending);
      try {
        return await sending;
      } finally {
        activeSends.delete(sending);
      }
    },
    async close() {
      // A send still running can move on to the next provider, which must not be closed yet.
      await Promise.allSettled(activeSends);
      // The async callback keeps one provider's synchronous throw from skipping the rest.
      const results = await Promise.allSettled(providers.map(async (provider) => provider.close()));
      const failed = results.find((result) => result.status === 'rejected');
      if (failed) throw failed.reason;
    },
  };
}

/** Copies every container in the request, the metadata and the attachment bytes. */
function copyRequest(request: SendEmailRequest): SendEmailRequest {
  return {
    ...request,
    to: [...request.to],
    cc: request.cc && [...request.cc],
    bcc: request.bcc && [...request.bcc],
    attachments: request.attachments?.map((attachment) => ({
      ...attachment,
      // By name, because the spread leaves out accessors a class defines.
      filename: attachment.filename,
      contentType: attachment.contentType,
      encoding: attachment.encoding,
      // Not `slice()`, which shares the memory of a Node Buffer.
      content: ArrayBuffer.isView(attachment.content) ? new Uint8Array(attachment.content) : attachment.content,
    })),
    headers: request.headers && { ...request.headers },
    tags: request.tags && { ...request.tags },
    metadata: copyMetadata(request.metadata),
  };
}

/** Copies metadata through its JSON text; metadata without one (a cycle, a BigInt) is returned as it is. */
function copyMetadata(metadata: SendEmailRequest['metadata']): SendEmailRequest['metadata'] {
  try {
    return JSON.parse(JSON.stringify(metadata));
  } catch {
    return metadata;
  }
}

const DEFAULT_FAILURE_MESSAGE = 'SendFn email delivery failed';

function responseFailure(response: SendEmailResponse, success: unknown): AttemptFailure {
  const error = response.error;
  // Provider responses are untrusted: anything unrecognised never causes a second send.
  const failureClass = success === false ? error?.failureClass : undefined;
  return {
    failureClass: failureClass === 'failover' || failureClass === 'uncertain' ? failureClass : 'never',
    message: nonEmptyString(error?.message) ?? DEFAULT_FAILURE_MESSAGE,
    code: nonEmptyString(error?.code),
    retryable: error?.retryable === true,
  };
}

function thrownFailure(error: unknown, failureClass: EmailFailureClass, defaultCode?: string): AttemptFailure {
  return {
    failureClass,
    message: nonEmptyString(readErrorField(error, 'message')) ?? nonEmptyString(error) ?? DEFAULT_FAILURE_MESSAGE,
    code: nonEmptyString(readErrorField(error, 'code')) ?? defaultCode,
    retryable: false,
    cause: error,
  };
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined;
}
