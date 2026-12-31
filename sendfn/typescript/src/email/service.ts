import { EmailTransactionSchema, type CommunicationEvent, type EmailTransaction } from '../server-types';
import type { Attachment, EmailConfig, SendEmailParams, SendfnOptions } from '../types';
import {
  EmailProviderError,
  SuppressionError,
  TemplateError,
  ValidationError
} from 'sendfn/errors';
import { SendfnDatabaseAdapter } from '../database/adapter';
import { createEmailFailoverRunner, type EmailFailoverOptions, type EmailFailoverRunner } from './failover';
import { EmailProvider, EmailSendAttempt, SendEmailRequest, SendEmailResponse } from './provider';
import { assertCustomEmailHeaders } from './headers';
import { TemplateEngine, TemplateRegistry } from '../templates/engine';
import { mapWithConcurrency, resolveConcurrency } from '../utils/concurrency';
import { v5 as uuidv5 } from 'uuid';

const DEFAULT_MAX_RECIPIENTS = 50;
const DEFAULT_MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
const DEFAULT_BULK_CONCURRENCY = 5;
const DEFAULT_RETRY_ATTEMPTS = 3;
const DEFAULT_RETRY_DELAY_MS = 1000;
const IDEMPOTENCY_NAMESPACE = 'f6ff2eac-697c-4df6-8d11-e5c37f652f53';
const IDEMPOTENCY_PENDING_RECLAIM_MS = 5 * 60 * 1000;
// Providers forget a key, Resend after 24 hours. An hour less leaves time for the repeat itself.
const IDEMPOTENCY_KEY_TRUSTED_MS = 23 * 60 * 60 * 1000;

function formatSender(address: string, displayName?: string): string {
  if (!displayName) return address;
  if (/[\r\n]/.test(displayName)) {
    throw new ValidationError('Email header values cannot contain line breaks', {
      code: 'SENDFN_VALIDATION_ERROR', retryable: false,
    });
  }
  const escapedName = displayName.replace(/([\\"])/g, '\\$1');
  return `"${escapedName}" <${address}>`;
}

function canonicalize(value: unknown): unknown {
  if (value instanceof Uint8Array) {
    return { bytes: Array.from(value, (byte) => byte.toString(16).padStart(2, '0')).join('') };
  }
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, entry]) => [key, canonicalize(entry)])
    );
  }
  return value;
}

export function createEmailRequestFingerprint(request: SendEmailRequest): string {
  const { idempotencyKey: _idempotencyKey, ...payload } = request;
  return uuidv5(JSON.stringify(canonicalize(payload)), IDEMPOTENCY_NAMESPACE);
}

/**
 * The attempts stored in a transaction's metadata. While a send is pending, the last
 * one is the provider in progress, kept as `uncertain` because it may already have sent.
 */
function storedAttempts(transaction: EmailTransaction): EmailSendAttempt[] | undefined {
  return EmailTransactionSchema.shape.attempts.safeParse(transaction.metadata?.emailAttempts).data;
}

export interface EmailProviderList extends EmailFailoverOptions {
  /** In the order they are tried; the first one is also the service's `provider`. */
  providers: readonly EmailProvider[];
}

export class EmailService {
  private readonly failover?: EmailFailoverRunner;
  private readonly activeSends = new Set<Promise<unknown>>();

  constructor(
    private provider: EmailProvider,
    private adapter: SendfnDatabaseAdapter,
    private templateEngine: TemplateEngine,
    private templateRegistry: TemplateRegistry,
    private config: EmailConfig,
    private options: SendfnOptions,
    private list?: EmailProviderList
  ) {
    this.failover = list && createEmailFailoverRunner(list.providers, {
      failoverOnUncertain: list.failoverOnUncertain,
      retryAttempts: options.retryAttempts ?? DEFAULT_RETRY_ATTEMPTS,
      retryDelay: options.retryDelay ?? DEFAULT_RETRY_DELAY_MS,
    });
  }

  async sendEmail(params: SendEmailParams): Promise<EmailTransaction> {
    const transaction = await this.track(this.sendTransaction(params));
    const attempts = this.failover && storedAttempts(transaction);
    return attempts ? { ...transaction, attempts } : transaction;
  }

  private async track<T>(sending: Promise<T>): Promise<T> {
    this.activeSends.add(sending);
    try {
      return await sending;
    } finally {
      this.activeSends.delete(sending);
    }
  }

  /** Closes the providers of a list, after the running sends have stored their result. */
  async close(): Promise<void> {
    await Promise.allSettled(this.activeSends);
    await this.failover?.close();
  }

  private async sendTransaction(params: SendEmailParams): Promise<EmailTransaction> {
    const transactionId = params.idempotencyKey
      ? uuidv5(JSON.stringify([params.userId, params.idempotencyKey]), IDEMPOTENCY_NAMESPACE)
      : undefined;
    let transaction: EmailTransaction | undefined;
    let staleTransaction: EmailTransaction | undefined;
    // Attempts of an earlier run that may have sent the message through another provider.
    let earlierAttempts: EmailSendAttempt[] = [];
    if (transactionId) {
      const existing = await this.adapter.getEmailTransaction(transactionId);
      if (existing && existing.status !== 'pending') return existing;
      if (existing && Date.now() - existing.updatedAt.getTime() < IDEMPOTENCY_PENDING_RECLAIM_MS) return existing;
      if (existing) {
        const stored = storedAttempts(existing);
        // A repeat starts at the first provider, so no other one may have been reached.
        const onlyFirstTried = stored
          ? stored.length === 1 && stored[0]!.provider === this.provider.name && existing.provider === this.provider.name
          : !this.list;
        const keyForgotten = this.list !== undefined && Date.now() - existing.createdAt.getTime() >= IDEMPOTENCY_KEY_TRUSTED_MS;
        const unclear = (!onlyFirstTried || keyForgotten) && this.list?.failoverOnUncertain !== true;
        const providers = this.list?.providers ?? [this.provider];
        if (unclear || !providers.every((provider) => provider.capabilities.supportsIdempotency)) {
          if (this.list && !(await this.claimStale(existing.id))) {
            return (await this.adapter.getEmailTransaction(existing.id)) ?? existing;
          }
          const closed = await this.adapter.updateEmailTransaction(existing.id, {
            status: 'failed',
            metadata: {
              ...(existing.metadata || {}),
              idempotencyState: 'ambiguous',
              failureCode: 'SENDFN_AMBIGUOUS_PENDING',
            },
          });
          if (!unclear) return closed;
          throw new EmailProviderError('An email provider may already have sent this message, so it is not sent again', {
            code: 'SENDFN_AMBIGUOUS_PENDING',
            retryable: false,
            attempts: stored,
          });
        }
        if (!onlyFirstTried) {
          earlierAttempts = stored ?? [{ provider: existing.provider, outcome: 'uncertain' }];
        }
        staleTransaction = existing;
      }
    }

    const recipients = this.normalizeRecipients(params);
    const rendered = this.resolveContent(params);
    this.assertTransportHeaders(params, recipients, rendered.subject);
    this.assertResolvedContent(rendered.subject, rendered.html, rendered.text);
    this.assertProviderLimits(recipients, params.attachments);
    const senderAddress = params.from ?? this.config.fromEmail;
    const providerRequest: SendEmailRequest = {
      from: formatSender(senderAddress, params.from ? undefined : this.config.fromName),
      to: recipients.to,
      cc: recipients.cc,
      bcc: recipients.bcc,
      subject: rendered.subject,
      html: rendered.html,
      text: rendered.text,
      attachments: params.attachments,
      replyTo: params.replyTo ?? this.config.replyTo,
      headers: params.headers,
      tags: params.tags
        ? Object.fromEntries(params.tags.map((tag) => [tag, tag]))
        : undefined,
      metadata: params.metadata,
    };
    const requestFingerprint = createEmailRequestFingerprint(providerRequest);
    if (staleTransaction && staleTransaction.metadata.requestFingerprint !== requestFingerprint) {
      throw new ValidationError('Idempotency key was used with a different email request', {
        code: 'SENDFN_IDEMPOTENCY_CONFLICT', retryable: false,
      });
    }
    await this.assertRecipientsNotSuppressed([
      ...recipients.to,
      ...recipients.cc,
      ...recipients.bcc,
    ]);

    const metadata = {
      ...(params.metadata || {}),
      requestFingerprint,
      ...(params.idempotencyKey ? { idempotencyKey: params.idempotencyKey } : {}),
    };
    const attemptsMetadata = (attempts: EmailSendAttempt[]) =>
      this.failover ? { emailAttempts: [...earlierAttempts, ...attempts] } : {};
    // Stored before a provider is called, so a restart knows that it may have sent the message.
    const inProgress = (provider: EmailProvider): EmailSendAttempt => ({ provider: provider.name, outcome: 'uncertain' });
    let savedAt = Date.now();

    if (staleTransaction) {
      transaction = await this.claimStale(staleTransaction.id) ?? undefined;
      if (!transaction) return (await this.adapter.getEmailTransaction(staleTransaction.id)) ?? staleTransaction;
      if (earlierAttempts.length) await this.adapter.updateEmailTransaction(transaction.id, {
        provider: this.provider.name,
        metadata: { ...metadata, ...attemptsMetadata([inProgress(this.provider)]) },
      });
    }

    if (!transaction) try {
      transaction = await this.adapter.createEmailTransaction({
      userId: params.userId,
      to: recipients.to.length === 1 ? recipients.to[0]! : recipients.to,
      from: senderAddress,
      subject: rendered.subject,
      templateId: params.templateId || null,
      templateData: params.templateData || null,
      provider: this.provider.name,
      providerMessageId: null,
      status: 'pending',
      sentAt: null,
      deliveredAt: null,
      bouncedAt: null,
      complainedAt: null,
      metadata: { ...metadata, ...attemptsMetadata([inProgress(this.provider)]) },
      }, transactionId);
    } catch (error) {
      if (!transactionId) throw error;
      const existing = await this.adapter.getEmailTransaction(transactionId);
      if (!existing) throw error;
      return existing;
    }

    const { id } = transaction;
    const recipientEmail = recipients.to[0] || null;
    const request = { ...providerRequest, idempotencyKey: params.idempotencyKey ? id : undefined };
    let sentBy = this.provider;
    let attempts: EmailSendAttempt[] = [];
    let mayHaveSent = staleTransaction !== undefined;
    let response: SendEmailResponse;
    try {
      if (this.failover) {
        ({ provider: sentBy, response, attempts } = await this.failover.send(request, {
          retryKey: id,
          // Past the reclaim time, another call with the same key may have taken the send up.
          mayHaveSent: () => mayHaveSent ||
            (params.idempotencyKey !== undefined && Date.now() - savedAt >= IDEMPOTENCY_PENDING_RECLAIM_MS),
          beforeFailover: async ({ attempts: tried, next }) => {
            attempts = [...tried];
            const previouslySavedAt = savedAt;
            mayHaveSent = false;
            savedAt = Date.now();
            await this.adapter.updateEmailTransaction(id, {
              provider: next.name,
              metadata: { ...metadata, ...attemptsMetadata([...tried, inProgress(next)]) },
            });
            // Stored too late: another call with the same key may have taken the send up before this write.
            if (params.idempotencyKey !== undefined && this.list?.failoverOnUncertain !== true &&
              Date.now() - previouslySavedAt >= IDEMPOTENCY_PENDING_RECLAIM_MS) {
              throw new EmailProviderError('Another call may already have sent this message, so the next email provider is not tried', {
                code: 'SENDFN_AMBIGUOUS_PENDING',
                retryable: false,
                attempts: [...tried.slice(0, -1), { ...tried[tried.length - 1]!, outcome: 'uncertain' }],
              });
            }
            const { provider, outcome, errorCode } = tried[tried.length - 1]!;
            await this.recordEmailEvent(id, recipientEmail, {
              eventType: 'failover',
              provider,
              metadata: { failureClass: outcome, nextProvider: next.name, ...(errorCode ? { code: errorCode } : {}) },
            });
          },
        }));
      } else {
        response = await this.sendWithRetry(request);
      }
    } catch (error) {
      if (this.failover && error instanceof EmailProviderError && error.attempts) attempts = [...error.attempts];
      const failedBy = attempts[attempts.length - 1]?.provider ?? this.provider.name;
      const sendError =
        error instanceof EmailProviderError
          ? error
          : new EmailProviderError(
              error instanceof Error ? error.message : 'Email sending failed',
              {
                code: 'SENDFN_INTERNAL_ERROR',
                retryable: false,
                details: {
                  provider: failedBy,
                },
                ...(this.failover ? { attempts } : {}),
              }
            );

      await this.adapter.updateEmailTransaction(id, {
        status: 'failed',
        ...(this.failover ? { provider: failedBy } : {}),
        metadata: {
          ...(params.metadata || {}),
          error: sendError.message,
          errorCode: sendError.code,
          ...attemptsMetadata(attempts),
        },
      });

      await this.recordEmailEvent(id, recipientEmail, {
        eventType: 'failed',
        provider: failedBy,
        metadata: {
          code: sendError.code,
          message: sendError.message,
        },
      });

      throw sendError;
    }

    const sentTransaction = await this.adapter.updateEmailTransaction(id, {
      status: 'sent',
      ...(this.failover ? { provider: sentBy.name, metadata: { ...metadata, ...attemptsMetadata(attempts) } } : {}),
      providerMessageId: response.providerMessageId,
      sentAt: response.timestamp,
    });

    await this.recordEmailEvent(id, recipientEmail, {
      eventType: 'sent',
      provider: sentBy.name,
      providerEventId: response.providerMessageId || null,
      metadata: {},
      eventTimestamp: response.timestamp,
    });

    return (await this.adapter.getEmailTransaction(id)) ?? sentTransaction;
  }

  private claimStale(id: string): Promise<EmailTransaction | null> {
    return this.adapter.claimStalePendingEmailTransaction(id, new Date(Date.now() - IDEMPOTENCY_PENDING_RECLAIM_MS));
  }

  private async recordEmailEvent(
    referenceId: string,
    recipientEmail: string | null,
    event: Pick<CommunicationEvent, 'eventType' | 'provider' | 'metadata'> &
      Partial<Pick<CommunicationEvent, 'providerEventId' | 'eventTimestamp'>>,
  ): Promise<void> {
    if (this.options.eventTracking === false) return;
    await this.adapter.recordEvent({
      referenceId,
      referenceType: 'email',
      providerEventId: null,
      recipientEmail,
      recipientPhone: null,
      deviceToken: null,
      eventTimestamp: new Date(),
      ...event,
    });
  }

  async sendBulkEmail(recipients: SendEmailParams[]): Promise<EmailTransaction[]> {
    return this.track(mapWithConcurrency(
      recipients,
      resolveConcurrency(this.options.bulkConcurrency, DEFAULT_BULK_CONCURRENCY),
      async (recipient) => this.sendEmail(recipient)
    ));
  }

  private normalizeRecipients(params: SendEmailParams): {
    to: string[];
    cc: string[];
    bcc: string[];
  } {
    return {
      to: Array.isArray(params.to) ? params.to : [params.to],
      cc: params.cc ? (Array.isArray(params.cc) ? params.cc : [params.cc]) : [],
      bcc: params.bcc ? (Array.isArray(params.bcc) ? params.bcc : [params.bcc]) : [],
    };
  }

  private assertTransportHeaders(
    params: SendEmailParams,
    recipients: { to: string[]; cc: string[]; bcc: string[] },
    subject: string,
  ): void {
    const addresses = [
      params.from ?? this.config.fromEmail,
      ...(params.replyTo ?? this.config.replyTo ? [params.replyTo ?? this.config.replyTo!] : []),
      ...recipients.to,
      ...recipients.cc,
      ...recipients.bcc,
    ];
    if (addresses.some((address) => /[\r\n,]/.test(address) || !this.provider.validateEmail(address))) {
      throw new ValidationError('Email addresses must be single valid mailboxes without control characters', {
        code: 'SENDFN_VALIDATION_ERROR', retryable: false,
      });
    }
    if (/[\r\n]/.test(subject) || (params.idempotencyKey !== undefined && /[\r\n]/.test(params.idempotencyKey))) {
      throw new ValidationError('Email header values cannot contain line breaks', {
        code: 'SENDFN_VALIDATION_ERROR', retryable: false,
      });
    }
    assertCustomEmailHeaders(params.headers);
  }

  private resolveContent(params: SendEmailParams): {
    subject: string;
    html?: string;
    text?: string;
  } {
    let subject = params.subject;
    let html = params.html;
    let text = params.text;

    if (params.templateId) {
      const template = this.templateRegistry.get(params.templateId);
      if (!template) {
        throw new TemplateError(`Template \`${params.templateId}\` was not found`, {
          code: 'SENDFN_TEMPLATE_NOT_FOUND',
          retryable: false,
        });
      }

      const data = params.templateData || {};
      this.templateEngine.validate(template, data);

      try {
        subject = this.templateEngine.render(template.subject, data, { escapeHtml: false });
        html = this.templateEngine.render(template.html, data);
        text = template.text ? this.templateEngine.render(template.text, data, { escapeHtml: false }) : text;
      } catch (error) {
        if (error instanceof TemplateError) {
          throw error;
        }

        throw new TemplateError('Failed to render email template', {
          code: 'SENDFN_TEMPLATE_RENDER_ERROR',
          details: {
            templateId: params.templateId,
          },
        });
      }
    }

    return {
      subject: subject?.trim() || '',
      html: html?.trim() || undefined,
      text,
    };
  }

  private assertResolvedContent(subject: string, html?: string, text?: string): void {
    if (!subject || (!html && !text?.trim())) {
      throw new ValidationError('Email must include a subject and HTML or text body', {
        code: 'SENDFN_VALIDATION_ERROR',
        retryable: false,
      });
    }
  }

  private async assertRecipientsNotSuppressed(recipients: string[]): Promise<void> {
    if (this.options.suppressionEnabled === false) {
      return;
    }

    for (const email of recipients) {
      if (await this.adapter.isEmailSuppressed(email)) {
        throw new SuppressionError('Recipient is suppressed', {
          code: 'SENDFN_SUPPRESSED',
          retryable: false,
          details: {
            recipient: email,
          },
        });
      }
    }
  }

  private assertProviderLimits(
    recipients: { to: string[]; cc: string[]; bcc: string[] },
    attachments?: Attachment[]
  ): void {
    const recipientCount = recipients.to.length + recipients.cc.length + recipients.bcc.length;
    const maxRecipients = this.provider.capabilities.maxRecipientsPerEmail || DEFAULT_MAX_RECIPIENTS;
    const maxAttachmentBytes =
      this.provider.capabilities.maxAttachmentSize || DEFAULT_MAX_ATTACHMENT_BYTES;

    if (recipientCount > maxRecipients || this.getAttachmentBytes(attachments) > maxAttachmentBytes) {
      throw new EmailProviderError('Email request exceeds provider limits', {
        code: 'SENDFN_PROVIDER_LIMIT',
        retryable: false,
        details: {
          recipientCount,
          attachmentBytes: this.getAttachmentBytes(attachments),
          maxRecipients,
          maxAttachmentBytes,
        },
      });
    }
  }

  private getAttachmentBytes(attachments?: Attachment[]): number {
    if (!attachments?.length) {
      return 0;
    }

    return attachments.reduce((total, attachment) => {
      if (Buffer.isBuffer(attachment.content)) {
        return total + attachment.content.length;
      }
      return total + Buffer.byteLength(attachment.content, attachment.encoding as BufferEncoding | undefined);
    }, 0);
  }

  private async sendWithRetry(request: SendEmailRequest): Promise<SendEmailResponse> {
    const maxAttempts = Math.max(1, this.options.retryAttempts ?? DEFAULT_RETRY_ATTEMPTS);
    const retryDelay = Math.max(0, this.options.retryDelay ?? DEFAULT_RETRY_DELAY_MS);
    let lastError: SendEmailResponse['error'];

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const response = await this.provider.sendEmail(request);

      if (response.success) {
        return response;
      }

      if (!response.error?.retryable) {
        throw new EmailProviderError(response.error?.message || 'Email sending failed', {
          code: response.error?.code || 'SENDFN_INTERNAL_ERROR',
          retryable: false,
          details: {
            attempts: attempt,
            provider: this.provider.name,
          },
        });
      }

      lastError = response.error;

      if (attempt < maxAttempts) {
        await this.wait(retryDelay);
      }
    }

    throw new EmailProviderError('Email provider retry limit exhausted', {
      code: 'SENDFN_PROVIDER_RETRY_EXHAUSTED',
      retryable: false,
      details: {
        attempts: maxAttempts,
        provider: this.provider.name,
        providerCode: lastError?.code,
      },
    });
  }

  private async wait(ms: number): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, ms));
  }
}
