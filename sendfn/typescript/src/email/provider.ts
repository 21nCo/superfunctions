import { Attachment } from '../types';

export interface EmailProvider {
  readonly name: string;
  readonly capabilities: EmailProviderCapabilities;

  initialize(): Promise<void>;

  sendEmail(params: SendEmailRequest): Promise<SendEmailResponse>;

  sendBulkEmail(params: SendEmailRequest[]): Promise<SendEmailResponse[]>;

  validateEmail(email: string): boolean;

  isHealthy(): Promise<boolean>;

  close(): Promise<void>;
}

export interface EmailProviderCapabilities {
  /** Provider enforces the supplied idempotency key across retried API calls. */
  supportsIdempotency?: boolean;
  supportsTemplates: boolean;
  supportsAttachments: boolean;
  supportsBulkSend: boolean;
  supportsScheduling: boolean;
  maxRecipientsPerEmail: number;
  maxAttachmentSize: number; // bytes
}

export interface SendEmailRequest {
  idempotencyKey?: string;
  from: string;
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  html?: string;
  text?: string;
  attachments?: Attachment[];
  replyTo?: string;
  headers?: Record<string, string>;
  tags?: Record<string, string>;
  metadata?: Record<string, any>;
}

/**
 * What a failed send means for the next provider in an ordered list:
 * - `failover`: the message was not sent and another provider may succeed.
 * - `never`: the message itself was refused, so no other provider is tried.
 * - `uncertain`: the message may have been sent, so another try could duplicate it.
 */
export type EmailFailureClass = 'failover' | 'never' | 'uncertain';

/** One provider tried for a message sent through an ordered provider list. */
export interface EmailSendAttempt {
  provider: string;
  outcome: 'sent' | EmailFailureClass;
  errorCode?: string;
}

export interface SendEmailResponse {
  success: boolean;
  messageId?: string;
  providerMessageId?: string;
  timestamp: Date;
  error?: {
    code: string;
    message: string;
    retryable: boolean;
    /** Treated as `never` when missing. */
    failureClass?: EmailFailureClass;
  };
}

/** Marks a request sent through a provider list. `Symbol.for`, because entry points are bundled separately. */
export const PROVIDER_LIST_REQUEST = Symbol.for('sendfn.providerListRequest');

/** Reads a field of an untrusted thrown value, whose accessor can itself throw. */
export function readErrorField(error: unknown, field: 'message' | 'code'): unknown {
  try {
    return (error as Record<string, unknown> | null | undefined)?.[field];
  } catch {
    return undefined;
  }
}

/**
 * Only a connection that was never made proves the message was not sent.
 * Workers `fetch` gives no error code, so its connection failures stay `uncertain`.
 */
export function requestFailureClass(error: unknown): EmailFailureClass {
  try {
    const cause = (error as { cause?: unknown } | null | undefined)?.cause;
    return isConnectFailure(error) || isConnectFailure(cause) ? 'failover' : 'uncertain';
  } catch {
    // An error that cannot be read proves nothing about the connection.
    return 'uncertain';
  }
}

function isConnectFailure(error: unknown): boolean {
  const { code, syscall, errors } = (error ?? {}) as { code?: unknown; syscall?: unknown; errors?: unknown };
  // Node reports one error per address it tried, for example IPv6 unreachable and IPv4 refused.
  if (Array.isArray(errors) && errors.length > 0) {
    return errors.some(isConnectFailure) &&
      errors.every((entry) => entry?.syscall === 'connect' || isConnectFailure(entry));
  }
  return code === 'ECONNREFUSED' || code === 'ENOTFOUND' || code === 'EAI_AGAIN' ||
    code === 'UND_ERR_CONNECT_TIMEOUT' || (code === 'ETIMEDOUT' && syscall === 'connect');
}
