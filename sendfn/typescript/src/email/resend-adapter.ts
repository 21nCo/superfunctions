import {
  PROVIDER_LIST_REQUEST,
  readErrorField,
  type EmailFailureClass,
  type EmailProvider,
  type EmailProviderCapabilities,
  type SendEmailRequest,
  type SendEmailResponse
} from './provider';
import type { ResendConfig } from '../types';
import { isBareEmail } from './address';

interface ResendEmailResponse {
  id?: string;
  message?: string;
  name?: string;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  return btoa(binary);
}

function attachmentToBase64(content: Uint8Array | string, encoding?: string): string {
  if (typeof content !== 'string') {
    return bytesToBase64(content);
  }
  if (encoding?.toLowerCase() === 'base64') {
    return content.replace(/\s/g, '');
  }
  if (encoding?.toLowerCase() === 'base64url') {
    const normalized = content.replace(/-/g, '+').replace(/_/g, '/');
    return normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '=');
  }
  return bytesToBase64(new TextEncoder().encode(content));
}

function metadataHeader(metadata: Record<string, any>): string {
  return bytesToBase64(new TextEncoder().encode(JSON.stringify(metadata)))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

/** Error names (https://resend.com/docs/api-reference/errors) for a key Resend does not accept, whatever the status. */
const CREDENTIAL_ERROR_NAMES: ReadonlySet<unknown> = new Set([
  'missing_api_key',
  'restricted_api_key',
  'suspended_api_key',
  'invalid_permission',
]);

/** The only 5xx error names that say the message was not sent. */
const OUTAGE_ERROR_NAMES: ReadonlySet<unknown> = new Set(['service_unavailable', 'dns_lookup_failed']);

function responseFailureClass(status: number, name: unknown): EmailFailureClass {
  // Another request with the same key is still in progress and may send the message.
  if (name === 'concurrent_idempotent_requests') return 'uncertain';
  // A redirect that was not followed: the endpoint may already have taken the message.
  if (status < 400) return 'uncertain';
  // Any other server or gateway error can follow a message that Resend already accepted.
  if (status >= 500) return OUTAGE_ERROR_NAMES.has(name) ? 'failover' : 'uncertain';
  if (CREDENTIAL_ERROR_NAMES.has(name) || status === 401 || status === 429) return 'failover';
  return 'never';
}

/**
 * Only a connection that was never made proves the message was not sent.
 * Workers `fetch` gives no error code, so its connection failures stay `uncertain`.
 */
function requestFailureClass(error: unknown): EmailFailureClass {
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

export class ResendAdapter implements EmailProvider {
  readonly name = 'resend';
  readonly capabilities: EmailProviderCapabilities = {
    supportsIdempotency: true,
    supportsTemplates: false,
    supportsAttachments: true,
    supportsBulkSend: true,
    supportsScheduling: false,
    maxRecipientsPerEmail: 50,
    maxAttachmentSize: 40 * 1024 * 1024,
  };

  private endpoint: string;

  constructor(private config: ResendConfig) {
    this.endpoint = config.endpoint ?? 'https://api.resend.com/emails';
  }

  async initialize(): Promise<void> {
    // No-op.
  }

  async sendEmail(params: SendEmailRequest): Promise<SendEmailResponse> {
    const timestamp = new Date();
    // A message that cannot be serialized was never sent and fails for its content.
    let failureClass: EmailFailureClass = 'never';

    try {
      const init = {
        method: 'POST',
        ...(PROVIDER_LIST_REQUEST in params ? { redirect: 'manual' as const } : {}),
        headers: {
          Authorization: `Bearer ${this.config.apiKey}`,
          'Content-Type': 'application/json',
          ...(params.idempotencyKey ? { 'Idempotency-Key': params.idempotencyKey } : {}),
        },
        body: JSON.stringify({
          from: params.from,
          to: params.to,
          cc: params.cc,
          bcc: params.bcc,
          subject: params.subject,
          html: params.html,
          text: params.text,
          reply_to: params.replyTo,
          attachments: params.attachments?.map((attachment) => ({
            filename: attachment.filename,
            content: attachmentToBase64(attachment.content, attachment.encoding),
            content_type: attachment.contentType,
          })),
          tags: params.tags
            ? Object.entries(params.tags).map(([name, value]) => ({ name, value }))
            : undefined,
          headers: {
            ...(params.headers ?? {}),
            ...(params.metadata ? { 'X-Sendfn-Metadata': metadataHeader(params.metadata) } : {}),
          },
        }),
      };

      let response: Response;
      try {
        response = await fetch(this.endpoint, init);
      } catch (error) {
        failureClass = requestFailureClass(error);
        throw error;
      }
      // Resend has answered, so an answer that cannot be read may belong to a sent message.
      failureClass = 'uncertain';

      let payload: ResendEmailResponse = {};
      if (PROVIDER_LIST_REQUEST in params && !response.ok && response.status < 400) {
        // The status of an unfollowed redirect says enough, and its body may never end.
        void response.body?.cancel().catch(() => {});
      } else {
        payload = (await response.json().catch(() => ({}))) as ResendEmailResponse;
      }

      if (!response.ok) {
        failureClass = responseFailureClass(response.status, payload?.name);
        return {
          success: false,
          timestamp,
          error: {
            code: payload.name ?? `RESEND_${response.status}`,
            message: payload.message ?? 'Resend email request failed',
            retryable: response.status === 429 || response.status >= 500,
            failureClass,
          },
        };
      }

      return {
        success: true,
        messageId: payload.id,
        providerMessageId: payload.id,
        timestamp,
      };
    } catch (error) {
      const message = error instanceof Error ? readErrorField(error, 'message') : undefined;
      return {
        success: false,
        timestamp,
        error: {
          code: 'RESEND_REQUEST_FAILED',
          message: typeof message === 'string' ? message : 'Resend request failed',
          retryable: true,
          failureClass,
        },
      };
    }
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
    return true;
  }

  async close(): Promise<void> {
    // No persistent resources.
  }
}

export function resendAdapter(config: ResendConfig): ResendAdapter {
  return new ResendAdapter(config);
}
