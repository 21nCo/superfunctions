import { EmailProviderError } from 'sendfn/errors';
import {
  readErrorField,
  type EmailFailureClass,
  type EmailProvider,
  type EmailSendAttempt,
  type SendEmailRequest,
  type SendEmailResponse,
} from './provider';

export interface EmailProviderSelection {
  emailProvider?: EmailProvider;
  /** Providers in the order they are tried. Mutually exclusive with `emailProvider`. */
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
  send(request: SendEmailRequest): Promise<EmailFailoverResult>;
  close(): Promise<void>;
}

interface AttemptFailure {
  failureClass: EmailFailureClass;
  message: string;
  code?: string;
  retryable: boolean;
  cause?: unknown;
}

/** Checks the provider settings and returns a copy of the ordered list, or `undefined` when no list is set. */
export function resolveEmailProviderList(selection: EmailProviderSelection): EmailProvider[] | undefined {
  const { emailProvider, emailProviders } = selection;
  if (emailProviders === undefined) return undefined;
  if (emailProvider !== undefined) {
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
  options: EmailFailoverOptions = {},
): EmailFailoverRunner {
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
  ): Promise<{ response: SendEmailResponse } | { failure: AttemptFailure }> {
    try {
      await initialize(provider);
    } catch (error) {
      // Nothing was sent yet, so the next provider cannot duplicate the message.
      return { failure: thrownFailure(error, 'failover', 'SENDFN_EMAIL_PROVIDER_INITIALIZE_FAILED') };
    }
    try {
      const response = await provider.sendEmail(request);
      // Read once: an untrusted response could answer differently the second time.
      const success: unknown = response.success;
      return success === true ? { response } : { failure: responseFailure(response, success) };
    } catch (error) {
      return { failure: thrownFailure(error, 'never') };
    }
  }

  async function sendInOrder(request: SendEmailRequest): Promise<EmailFailoverResult> {
    const attempts: EmailSendAttempt[] = [];
    let failure: AttemptFailure | undefined;

    for (const provider of providers) {
      // A copy per attempt: a provider that edits its request cannot change the next one's message.
      const result = await attempt(provider, copyRequest(request));
      if ('response' in result) {
        attempts.push({ provider: provider.name, outcome: 'sent' });
        return { provider, response: result.response, request, attempts };
      }

      failure = result.failure;
      attempts.push({
        provider: provider.name,
        outcome: failure.failureClass,
        ...(failure.code ? { errorCode: failure.code } : {}),
      });
      const tryNext = failure.failureClass === 'failover' ||
        (failure.failureClass === 'uncertain' && options.failoverOnUncertain === true);
      if (!tryNext) break;
    }

    throw new EmailProviderError(failure?.message ?? DEFAULT_FAILURE_MESSAGE, {
      ...(failure?.code ? { code: failure.code } : {}),
      retryable: failure?.retryable ?? false,
      cause: failure?.cause,
      attempts,
    });
  }

  return {
    async send(request) {
      // Copied before the first await, so the caller cannot change a message that was already checked.
      const sending = sendInOrder(copyRequest(request));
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

/** Copies every container in the request, nested metadata included, and the attachment bytes. */
function copyRequest(request: SendEmailRequest): SendEmailRequest {
  return {
    ...request,
    to: [...request.to],
    cc: request.cc && [...request.cc],
    bcc: request.bcc && [...request.bcc],
    attachments: request.attachments?.map((attachment) => ({
      ...attachment,
      // Not `slice()`, which shares the memory of a Node Buffer.
      content: ArrayBuffer.isView(attachment.content) ? new Uint8Array(attachment.content) : attachment.content,
    })),
    headers: request.headers && { ...request.headers },
    tags: request.tags && { ...request.tags },
    metadata: request.metadata && copyMetadataValue({ ...request.metadata }, new Map()),
  };
}

/**
 * Copies nested plain objects, arrays, dates, maps and sets. Anything else (a function, a class
 * instance) and anything that cannot be read stays shared: unlike `structuredClone`, this never
 * throws, so it refuses no metadata that a provider accepts.
 */
function copyMetadataValue<T>(value: T, copies: Map<unknown, unknown>): T {
  if (typeof value !== 'object' || value === null) return value;
  if (copies.has(value)) return copies.get(value) as T;
  try {
    return copyMetadataContainer(value, copies) as T;
  } catch {
    copies.set(value, value);
    return value;
  }
}

function copyMetadataContainer(source: object, copies: Map<unknown, unknown>): unknown {
  // Each copy is registered before its contents are copied, so a cycle ends.
  const register = <C extends object>(copy: C): C => {
    copies.set(source, copy);
    return copy;
  };
  const prototype: unknown = Object.getPrototypeOf(source);
  if (prototype === Date.prototype) return register(new Date((source as Date).getTime()));
  if (prototype === Map.prototype) {
    const copy = register(new Map<unknown, unknown>());
    for (const [key, item] of source as Map<unknown, unknown>) {
      copy.set(copyMetadataValue(key, copies), copyMetadataValue(item, copies));
    }
    return copy;
  }
  if (prototype === Set.prototype) {
    const copy = register(new Set<unknown>());
    for (const item of source as Set<unknown>) copy.add(copyMetadataValue(item, copies));
    return copy;
  }

  const isArray = Array.isArray(source);
  // Also true for a plain object or array of another realm; false for a class instance.
  const objectPrototype = isArray && prototype !== null ? Object.getPrototypeOf(prototype) : prototype;
  if (objectPrototype !== null && Object.getPrototypeOf(objectPrototype) !== null) return register(source);

  const copy = register(isArray ? [] : Object.create(prototype as object | null) as object);
  for (const key of Reflect.ownKeys(source)) {
    let property = Object.getOwnPropertyDescriptor(source, key)!;
    // A hidden property, such as an array's length, and one whose getter throws are kept as they are.
    if (property.enumerable) {
      try {
        const value = copyMetadataValue(Reflect.get(source, key), copies);
        property = { value, enumerable: true, writable: true, configurable: true };
      } catch {}
    }
    // Defined, not assigned, so a `__proto__` key stays data.
    Object.defineProperty(copy, key, property);
  }
  return copy;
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
