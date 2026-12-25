import {
  readErrorField,
  type EmailFailureClass,
  type EmailProvider,
  type EmailProviderCapabilities,
  type SendEmailRequest,
  type SendEmailResponse
} from './provider';
import { isBareEmail } from './address';
import { assertCustomEmailHeaders } from './headers';
import { ValidationError } from 'sendfn/errors';

/** Address object accepted by the Cloudflare Email Service `send()` API. */
export interface CloudflareEmailAddress {
  email: string;
  name: string;
}

/** Structured message accepted by `env.<BINDING>.send()` (Cloudflare Email Service). */
export interface CloudflareEmailMessage {
  from: string | CloudflareEmailAddress;
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  html?: string;
  text?: string;
  replyTo?: string | CloudflareEmailAddress;
  headers?: Record<string, string>;
}

/**
 * Structural type of a Workers `send_email` binding, so this package does not
 * depend on `@cloudflare/workers-types`.
 */
export interface CloudflareSendEmailBinding {
  send(message: CloudflareEmailMessage): Promise<{ messageId?: string } | void>;
}

export interface CloudflareEmailConfig {
  /** The Worker's `send_email` binding, for example `env.EMAIL`. */
  binding: CloudflareSendEmailBinding;
}

/**
 * Error codes documented for the binding
 * (https://developers.cloudflare.com/email-service/api/send-emails/workers-api/).
 * Only transient or rate-limit conditions are retryable:
 * - E_RATE_LIMIT_EXCEEDED: "Sending rate or concurrent send limit reached".
 * - E_INTERNAL_SERVER_ERROR: "Email Service temporarily unavailable".
 * - E_EMAIL_SENDING_NOT_READY: onboarding in progress; the docs say to retry later.
 * Every other documented code (including E_DAILY_LIMIT_EXCEEDED, whose quota
 * resets daily, and E_DELIVERY_FAILED) is non-retryable.
 */
export const CLOUDFLARE_EMAIL_ERROR_CODES: Readonly<Record<string, boolean>> = Object.freeze({
  E_VALIDATION_ERROR: false,
  E_FIELD_MISSING: false,
  E_TOO_MANY_RECIPIENTS: false,
  E_TOO_MANY_ATTACHMENTS: false,
  E_SENDER_NOT_VERIFIED: false,
  E_SENDER_DOMAIN_NOT_AVAILABLE: false,
  E_SENDER_DOMAIN_NOT_CONFIGURED: false,
  E_EMAIL_SENDING_NOT_READY: true,
  E_RECIPIENT_NOT_ALLOWED: false,
  E_RECIPIENT_PLAN_RESTRICTED: false,
  E_RECIPIENT_SUPPRESSED: false,
  E_ACCOUNT_SUSPENDED: false,
  E_CONTENT_TOO_LARGE: false,
  E_DELIVERY_FAILED: false,
  E_RATE_LIMIT_EXCEEDED: true,
  E_DAILY_LIMIT_EXCEEDED: false,
  E_INTERNAL_SERVER_ERROR: true,
  E_HEADER_NOT_ALLOWED: false,
  E_HEADER_USE_API_FIELD: false,
  E_HEADER_VALUE_INVALID: false,
  E_HEADER_VALUE_TOO_LONG: false,
  E_HEADER_NAME_INVALID: false,
  E_HEADERS_TOO_LARGE: false,
  E_HEADERS_TOO_MANY: false,
});

/** Documented codes another provider can recover from; every other documented code is `never`. */
const FAILOVER_ERROR_CODES: ReadonlySet<string> = new Set([
  'E_RATE_LIMIT_EXCEEDED',
  'E_DAILY_LIMIT_EXCEEDED',
  'E_INTERNAL_SERVER_ERROR',
  'E_EMAIL_SENDING_NOT_READY',
  'E_ACCOUNT_SUSPENDED',
]);

function toCloudflareAddress(value: string): string | CloudflareEmailAddress {
  const trimmed = value.trim();
  if (isBareEmail(trimmed) || !trimmed.endsWith('>')) {
    return trimmed;
  }
  const open = trimmed.lastIndexOf('<');
  if (open < 0) {
    return trimmed;
  }
  let name = trimmed.slice(0, open).trim();
  if (name.length >= 2 && name.startsWith('"') && name.endsWith('"')) {
    name = name.slice(1, -1).replace(/\\(.)/g, '$1');
  }
  name = name.trim();
  const email = trimmed.slice(open + 1, -1).trim();
  if (!isBareEmail(email)) {
    return trimmed;
  }
  return name ? { email, name } : email;
}

function failure(
  timestamp: Date,
  code: string,
  message: string,
  retryable: boolean,
  failureClass: EmailFailureClass,
): SendEmailResponse {
  return { success: false, timestamp, error: { code, message, retryable, failureClass } };
}

/** Reads the message id once; one that cannot be read counts as missing. */
function readMessageId(result: unknown): string | undefined {
  try {
    const messageId = (result as { messageId?: unknown } | null | undefined)?.messageId;
    return typeof messageId === 'string' && messageId ? messageId : undefined;
  } catch {
    return undefined;
  }
}

export class CloudflareEmailAdapter implements EmailProvider {
  readonly name = 'cloudflare-email';
  readonly capabilities: EmailProviderCapabilities = {
    supportsIdempotency: false,
    supportsTemplates: false,
    supportsAttachments: false,
    supportsBulkSend: true,
    supportsScheduling: false,
    maxRecipientsPerEmail: 50,
    maxAttachmentSize: 0,
  };

  constructor(private config: CloudflareEmailConfig) {}

  async initialize(): Promise<void> {
    // No-op.
  }

  async sendEmail(params: SendEmailRequest): Promise<SendEmailResponse> {
    const timestamp = new Date();

    if (params.attachments?.length) {
      return failure(
        timestamp,
        'ATTACHMENTS_UNSUPPORTED',
        'The Cloudflare Email provider does not support attachments',
        false,
        'never',
      );
    }

    try {
      assertCustomEmailHeaders(params.headers);
    } catch (error) {
      if (error instanceof ValidationError) {
        return failure(timestamp, 'SENDFN_VALIDATION_ERROR', error.message, false, 'never');
      }
      throw error;
    }

    const binding = this.config.binding;
    if (!binding || typeof binding.send !== 'function') {
      return failure(
        timestamp,
        'CLOUDFLARE_EMAIL_BINDING_MISSING',
        'Cloudflare send_email binding is not configured',
        false,
        'failover',
      );
    }

    const message: CloudflareEmailMessage = {
      from: toCloudflareAddress(params.from),
      to: params.to,
      subject: params.subject,
    };
    if (params.cc?.length) message.cc = params.cc;
    if (params.bcc?.length) message.bcc = params.bcc;
    if (params.html) message.html = params.html;
    if (params.text) message.text = params.text;
    if (params.replyTo) message.replyTo = toCloudflareAddress(params.replyTo);
    if (params.headers && Object.keys(params.headers).length) message.headers = { ...params.headers };

    let result: unknown;
    try {
      result = await binding.send(message);
    } catch (error) {
      const code = readErrorField(error, 'code');
      const rawMessage = typeof error === 'string' ? error : readErrorField(error, 'message');
      const message = typeof rawMessage === 'string' && rawMessage ? rawMessage : 'Cloudflare email send failed';
      if (typeof code === 'string' && Object.prototype.hasOwnProperty.call(CLOUDFLARE_EMAIL_ERROR_CODES, code)) {
        return failure(
          timestamp,
          code,
          message,
          CLOUDFLARE_EMAIL_ERROR_CODES[code]!,
          FAILOVER_ERROR_CODES.has(code) ? 'failover' : 'never',
        );
      }
      return failure(timestamp, 'CLOUDFLARE_EMAIL_ERROR', message, false, 'uncertain');
    }

    // Outside the catch above: the send went through, so no error from here on means it was refused.
    const messageId = readMessageId(result);
    if (!messageId) {
      // Acceptance is not acknowledged; do not mark retryable, to avoid a duplicate send.
      return failure(
        timestamp,
        'CLOUDFLARE_EMAIL_NO_MESSAGE_ID',
        'Cloudflare Email Service did not return a message id',
        false,
        'uncertain',
      );
    }
    return { success: true, messageId, providerMessageId: messageId, timestamp };
  }

  async sendBulkEmail(params: SendEmailRequest[]): Promise<SendEmailResponse[]> {
    const results: SendEmailResponse[] = [];
    for (const request of params) {
      results.push(await this.sendEmail(request));
    }
    return results;
  }

  validateEmail(email: string): boolean {
    return isBareEmail(email);
  }

  async isHealthy(): Promise<boolean> {
    return Boolean(this.config.binding && typeof this.config.binding.send === 'function');
  }

  async close(): Promise<void> {
    // No persistent resources.
  }
}

export function cloudflareEmailAdapter(config: CloudflareEmailConfig): CloudflareEmailAdapter {
  return new CloudflareEmailAdapter(config);
}
