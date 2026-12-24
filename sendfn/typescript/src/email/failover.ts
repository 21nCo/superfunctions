import { EmailProviderError } from 'sendfn/errors';
import type {
  EmailFailureClass,
  EmailProvider,
  EmailSendAttempt,
  SendEmailRequest,
  SendEmailResponse,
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
   */
  failoverOnUncertain?: boolean;
}

export interface EmailFailoverResult {
  /** The provider that sent the message. */
  provider: EmailProvider;
  response: SendEmailResponse;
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
      return response.success === true ? { response } : { failure: responseFailure(response) };
    } catch (error) {
      return { failure: thrownFailure(error, 'never') };
    }
  }

  return {
    async send(request) {
      const attempts: EmailSendAttempt[] = [];
      let failure: AttemptFailure | undefined;

      for (const provider of providers) {
        const result = await attempt(provider, request);
        if ('response' in result) {
          attempts.push({ provider: provider.name, outcome: 'sent' });
          return { provider, response: result.response, attempts };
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
    },
    async close() {
      // The async callback keeps one provider's synchronous throw from skipping the rest.
      const results = await Promise.allSettled(providers.map(async (provider) => provider.close()));
      const failed = results.find((result) => result.status === 'rejected');
      if (failed) throw failed.reason;
    },
  };
}

const DEFAULT_FAILURE_MESSAGE = 'SendFn email delivery failed';

function responseFailure(response: SendEmailResponse): AttemptFailure {
  const error = response.error;
  // Provider responses are untrusted: anything unrecognised never causes a second send.
  const failureClass = response.success === false ? error?.failureClass : undefined;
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
    message: nonEmptyString(readField(error, 'message')) ?? nonEmptyString(error) ?? DEFAULT_FAILURE_MESSAGE,
    code: nonEmptyString(readField(error, 'code')) ?? defaultCode,
    retryable: false,
    cause: error,
  };
}

/** Reads a field of an untrusted thrown value, whose accessor can itself throw. */
function readField(value: unknown, field: 'message' | 'code'): unknown {
  try {
    return (value as Record<string, unknown> | null | undefined)?.[field];
  } catch {
    return undefined;
  }
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined;
}
