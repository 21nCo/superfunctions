import {
  requestFailureClass,
  EmailFailureClass,
  EmailProvider,
  EmailProviderCapabilities,
  SendEmailRequest,
  SendEmailResponse
} from './provider';
import { AwsSesConfig } from '../types';
import type { SESClient, SendEmailCommand, SendRawEmailCommand } from '@aws-sdk/client-ses';
import loadSdk from '#sendfn-sdk/aws-ses';
import { loadProviderSdk } from '../utils/provider-dependency';
import { isBareEmail } from './address';
import { Readable } from 'node:stream';
import * as events from 'node:events';

export interface SesSendOptions { signal?: AbortSignal }

/**
 * Listens for an abort in a way another listener's stopImmediatePropagation()
 * cannot block (Node's events.addAbortListener, else a derived AbortSignal.any),
 * falling back to a plain listener on runtimes with neither (where such a
 * listener can delay cancellation until the attempt timeout). Returns the
 * unsubscribe function.
 */
function subscribeAbort(signal: AbortSignal | undefined, listener: () => void): () => void {
  if (!signal) return () => {};
  const add = (events as { addAbortListener?: (signal: AbortSignal, listener: () => void) => Record<symbol, () => void> }).addAbortListener;
  const dispose = (Symbol as { dispose?: symbol }).dispose;
  if (typeof add === 'function' && dispose) {
    const subscription = add(signal, listener);
    return () => subscription[dispose]();
  }
  // A private derived signal: nobody else holds it, so no other listener can stop its event.
  const any = (AbortSignal as { any?: (signals: AbortSignal[]) => AbortSignal }).any;
  if (typeof any === 'function') {
    const forwarded = any.call(AbortSignal, [signal]);
    forwarded.addEventListener('abort', listener, { once: true });
    return () => forwarded.removeEventListener('abort', listener);
  }
  signal.addEventListener('abort', listener, { once: true });
  return () => signal.removeEventListener('abort', listener);
}
export type { AwsSesConfig } from '../types';
export type { SendEmailRequest, SendEmailResponse } from './provider';

function encodeSesAddress(value: string, foldLongHeader = false): string {
  if (/[\r\n]/.test(value)) throw new Error('Invalid sender address');
  if (/^[\x00-\x7f]*$/.test(value)) return value;
  const mailboxStart = value.lastIndexOf('<');
  if (mailboxStart <= 0 || !value.endsWith('>')) return value;
  const mailbox = value.slice(mailboxStart);
  let displayName = value.slice(0, mailboxStart).trim();
  if (displayName.includes('<') || mailbox.slice(1, -1).includes('<') || mailbox.slice(1, -1).includes('>')) {
    return value;
  }
  if (displayName.startsWith('"') && displayName.endsWith('"')) {
    displayName = displayName.slice(1, -1).replace(/\\([\\"])/g, '$1');
  }
  const chunks: string[] = [];
  let chunk = '';
  let chunkBytes = 0;
  // Raw headers reserve six characters for `From: ` on the first physical line.
  const maxChunkBytes = foldLongHeader ? 42 : 45;
  for (const character of displayName) {
    const bytes = Buffer.byteLength(character, 'utf8');
    if (chunk && chunkBytes + bytes > maxChunkBytes) {
      chunks.push(chunk);
      chunk = '';
      chunkBytes = 0;
    }
    chunk += character;
    chunkBytes += bytes;
  }
  if (chunk) chunks.push(chunk);
  const encodedWords = chunks.map((part) => `=?UTF-8?B?${Buffer.from(part, 'utf8').toString('base64')}?=`);
  if (foldLongHeader) {
    if (encodedWords.length > 1) return `${encodedWords.join('\n ')}\n ${mailbox}`;
    if (`From: ${encodedWords[0]} ${mailbox}`.length > 76) return `${encodedWords[0]}\n ${mailbox}`;
  }
  return `${encodedWords.join(' ')} ${mailbox}`;
}

export class AwsSesAdapter implements EmailProvider {
  readonly name = 'aws-ses';
  readonly capabilities: EmailProviderCapabilities = {
    supportsIdempotency: false,
    supportsTemplates: true,
    supportsAttachments: true,
    supportsBulkSend: true,
    supportsScheduling: false,
    maxRecipientsPerEmail: 50,
    maxAttachmentSize: 10 * 1024 * 1024,
  };

  private readonly sdk: typeof import('@aws-sdk/client-ses');
  private sesClient: SESClient;
  private readonly active = new Map<Promise<SendEmailResponse>, AbortController>();
  private closing = false;
  private closeTask?: Promise<void>;
  private readonly timeoutMs: number;
  private readonly maxResponseBytes: number;

  constructor(private config: AwsSesConfig) {
    this.timeoutMs = config.timeoutMs ?? 30_000;
    this.maxResponseBytes = config.maxResponseBytes ?? 1024 * 1024;
    for (const [name, value] of Object.entries({ timeoutMs: this.timeoutMs, maxResponseBytes: this.maxResponseBytes })) {
      if (!Number.isSafeInteger(value) || value < 1 || value > 2_147_483_647) throw new Error(`Invalid SES ${name}`);
    }
    if (config.endpoint !== undefined) {
      const endpoint = new URL(config.endpoint);
      if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password || config.endpoint.includes('#')) throw new Error('Invalid SES endpoint');
    }
    this.sdk = loadProviderSdk('@aws-sdk/client-ses', loadSdk);
    this.sesClient = new this.sdk.SESClient({
      maxAttempts: 1,
      // Adaptive mode's client-side rate limiter waits without honoring the abort signal.
      retryMode: 'standard',
      // 'auto' can start an EC2 metadata lookup that ignores the abort signal.
      defaultsMode: 'legacy',
      endpoint: config.endpoint,
      region: config.region,
      credentials: {
        accessKeyId: config.accessKeyId,
        secretAccessKey: config.secretAccessKey,
      },
    });
    // Retain the SDK signing and transport. Bound its response before deserialization,
    // including bodies that stall after headers (SDK socket timers need not cover these).
    const handler = this.sesClient.config.requestHandler;
    const handle = handler.handle.bind(handler);
    handler.handle = async (request, options) => {
      const result = await handle(request, options);
      const body = result.response.body;
      if (!(body instanceof Readable)) throw new Error('Unsupported SES response stream');
      // Every send below supplies our native AbortController signal.
      const signal = (options && 'abortSignal' in options ? options.abortSignal : undefined) as AbortSignal | undefined;
      const abort = () => body.destroy(new Error('SES operation aborted'));
      signal?.addEventListener('abort', abort, { once: true });
      try {
        if (signal?.aborted) abort();
        const chunks: Buffer[] = [];
        let bytes = 0;
        for await (const chunk of body) {
          const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          bytes += buffer.length;
          if (bytes > this.maxResponseBytes) throw new Error('SES response exceeds configured limit');
          chunks.push(buffer);
        }
        if (signal?.aborted) throw new Error('SES operation aborted');
        result.response.body = Readable.from([Buffer.concat(chunks, bytes)]);
        return result;
      } finally {
        signal?.removeEventListener('abort', abort);
        body.destroy();
      }
    };
  }

  async initialize(): Promise<void> {
    // No-op
  }

  sendEmail(params: SendEmailRequest, options: SesSendOptions = {}): Promise<SendEmailResponse> {
    if (this.closing) return Promise.resolve(this.handleError(new Error('SES provider is closed')));
    const controller = new AbortController();
    // Registered before anything reads the request or its options, so a close() started
    // from a getter still aborts and drains this send.
    let start!: (send: Promise<SendEmailResponse>) => void;
    const operation = new Promise<SendEmailResponse>(resolve => { start = resolve; });
    this.active.set(operation, controller);
    void operation.then(() => this.active.delete(operation), () => this.active.delete(operation));
    // The request is read and its command built before sendEmail returns, so a caller
    // that reuses the request object afterwards cannot change this send.
    start(this.send(params, options, controller));
    return operation;
  }

  private async send(params: SendEmailRequest, options: SesSendOptions, controller: AbortController): Promise<SendEmailResponse> {
    let unsubscribe = () => {};
    let timer: ReturnType<typeof setTimeout> | undefined;
    let caller: AbortSignal | undefined;
    let requested = false;
    try {
      caller = options.signal;
      const abort = () => controller.abort();
      unsubscribe = subscribeAbort(caller, abort);
      timer = setTimeout(abort, this.timeoutMs);
      // The caller's signal is also read directly, for runtimes where a listener can still be stopped.
      const cancelled = () => controller.signal.aborted || caller?.aborted === true;
      if (cancelled()) throw new Error('SES operation aborted');
      const raw = Boolean(params.attachments?.length || Object.keys(params.headers ?? {}).length || params.idempotencyKey);
      const command = raw ? this.rawEmailCommand(params) : this.simpleEmailCommand(params);
      if (cancelled()) throw new Error('SES operation aborted');
      const sent = { abortSignal: controller.signal };
      requested = true;
      const result = command instanceof this.sdk.SendRawEmailCommand ? await this.sesClient.send(command, sent) : await this.sesClient.send(command, sent);
      if (cancelled()) throw new Error('SES operation aborted');
      if (typeof result.MessageId !== 'string' || !result.MessageId.trim()) throw new Error('SES response has no message receipt');
      return {
        success: true,
        messageId: result.MessageId,
        providerMessageId: result.MessageId,
        timestamp: new Date(),
      };
    } catch (error) {
      // A send cancelled while the SDK was still parsing an error answer reports the abort, never a retryable code.
      if (controller.signal.aborted || caller?.aborted === true) return this.handleError(new Error('SES operation aborted'));
      // A message that cannot be written as a command was never sent and fails for its content.
      return this.handleError(error, requested ? undefined : 'never');
    } finally {
      clearTimeout(timer);
      unsubscribe();
    }
  }

  private simpleEmailCommand(params: SendEmailRequest): SendEmailCommand {
    return new this.sdk.SendEmailCommand({
      Source: encodeSesAddress(params.from),
      Destination: {
        ToAddresses: copyList(params.to),
        CcAddresses: copyList(params.cc),
        BccAddresses: copyList(params.bcc),
      },
      Message: {
        Subject: { Data: params.subject },
        Body: {
          Html: params.html ? { Data: params.html } : undefined,
          Text: params.text ? { Data: params.text } : undefined,
        },
      },
      ConfigurationSetName: this.config.configurationSetName,
      ReplyToAddresses: params.replyTo ? [params.replyTo] : undefined,
      Tags: Object.entries(params.tags ?? {}).map(([Name, Value]) => ({ Name, Value })),
    });
  }

  private rawEmailCommand(params: SendEmailRequest): SendRawEmailCommand {
    const boundary = `----=_Part_${Date.now()}`;
    let rawMessage = '';

    // Headers
    rawMessage += `From: ${encodeSesAddress(params.from, true)}\n`;
    rawMessage += `To: ${params.to.join(', ')}\n`;
    if (params.cc?.length) rawMessage += `Cc: ${params.cc.join(', ')}\n`;
    rawMessage += `Subject: ${params.subject}\n`;
    if (params.replyTo) rawMessage += `Reply-To: ${params.replyTo}\n`;
    for (const [name, value] of Object.entries(params.headers ?? {})) {
      if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name) || /[\r\n]/.test(value)) throw new Error('Invalid custom email header');
      rawMessage += `${name}: ${value}\n`;
    }
    if (params.idempotencyKey) rawMessage += `X-Sendfn-Idempotency-Key: ${params.idempotencyKey.replace(/[\r\n]/g, '')}\n`;
    rawMessage += `MIME-Version: 1.0\n`;
    rawMessage += `Content-Type: multipart/mixed; boundary="${boundary}"\n\n`;

    // Body (Multipart Alternative for Text/HTML)
    const altBoundary = `----=_Part_${Date.now()}_Alt`;
    rawMessage += `--${boundary}\n`;
    rawMessage += `Content-Type: multipart/alternative; boundary="${altBoundary}"\n\n`;

    // Text Part
    if (params.text) {
      rawMessage += `--${altBoundary}\n`;
      rawMessage += `Content-Type: text/plain; charset=UTF-8\n\n`;
      rawMessage += `${params.text}\n\n`;
    }

    // HTML Part
    if (params.html) {
      rawMessage += `--${altBoundary}\n`;
      rawMessage += `Content-Type: text/html; charset=UTF-8\n\n`;
      rawMessage += `${params.html}\n\n`;
    }

    rawMessage += `--${altBoundary}--

`;

    // Attachments
    if (params.attachments) {
      for (const att of params.attachments) {
        const filename = sanitizeMimeParameter(att.filename);
        const contentType = validateAttachmentContentType(att.contentType);
        rawMessage += `--${boundary}\n`;
        rawMessage += `Content-Type: ${contentType}; name="${filename}"\n`;
        rawMessage += `Content-Transfer-Encoding: base64\n`;
        rawMessage += `Content-Disposition: attachment; filename="${filename}"\n\n`;

        const content = typeof att.content === 'string'
          ? Buffer.from(att.content, att.encoding as BufferEncoding | undefined).toString('base64')
          : Buffer.from(att.content).toString('base64');

        const chunked = content.match(/.{1,76}/g)?.join('\n') || content;
        rawMessage += `${chunked}\n\n`;
      }
    }

    rawMessage += `--${boundary}--
`;

    return new this.sdk.SendRawEmailCommand({
      RawMessage: { Data: Buffer.from(rawMessage) },
      Destinations: [...params.to, ...(params.cc ?? []), ...(params.bcc ?? [])],
      ConfigurationSetName: this.config.configurationSetName,
      Tags: Object.entries(params.tags ?? {}).map(([Name, Value]) => ({ Name, Value })),
    });
  }

  async sendBulkEmail(params: SendEmailRequest[]): Promise<SendEmailResponse[]> {
    const results: SendEmailResponse[] = [];
    for (const req of params) {
        results.push(await this.sendEmail(req));
    }
    return results;
  }

  validateEmail(email: string): boolean {
    return isBareEmail(email);
  }

  async isHealthy(): Promise<boolean> {
    try {
      return true;
    } catch {
      return false;
    }
  }

  close(): Promise<void> {
    if (!this.closeTask) {
      this.closing = true;
      for (const controller of this.active.values()) controller.abort();
      this.closeTask = (async () => {
        // Every send settles before the client goes, even if one rejected.
        await Promise.allSettled([...this.active.keys()]);
        this.sesClient.destroy();
      })();
      void this.closeTask.catch(() => {});
    }
    return this.closeTask;
  }

  private handleError(error: unknown, failureClass?: EmailFailureClass): SendEmailResponse {
    let failure: Error;
    try {
      failure = error instanceof Error ? error : new Error('Unknown SES failure');
    } catch {
      failure = new Error('Unknown SES failure'); // A hostile value (a throwing proxy) is not inspected.
    }
    let code = 'SENDFN_INTERNAL_ERROR';
    let retryable = false;

    if (failure instanceof this.sdk.MessageRejected) {
      code = 'MESSAGE_REJECTED';
    } else if (failure instanceof this.sdk.LimitExceededException) {
      code = 'LIMIT_EXCEEDED';
      retryable = true;
    } else if (failure.name === 'ThrottlingException') {
      code = 'THROTTLING';
      retryable = true;
    } else if (SES_THROTTLING_ERRORS.has(failure.name)) {
      // The SDK makes one attempt, so a throttling answer is retried by EmailService instead.
      code = 'THROTTLING';
      retryable = true;
    }

    return {
      success: false,
      timestamp: new Date(),
      error: {
        code,
        message: failure.message || 'Unknown error occurred',
        retryable,
        // Every retryable answer is a throttling or quota refusal.
        failureClass: failureClass ?? (retryable ? 'failover' : sesFailureClass(failure)),
      },
    };
  }
}

// Throttling answers mean SES refused the request. Server errors and timeouts are not
// retried: SES can return them after accepting the message, so delivery is unknown.
const SES_THROTTLING_ERRORS = new Set(['Throttling', 'TooManyRequestsException']);

/** Names (https://docs.aws.amazon.com/ses/latest/APIReference/CommonErrors.html) for credentials or permissions SES does not accept. */
const SES_CREDENTIAL_ERRORS: ReadonlySet<string> = new Set([
  'AccessDenied',
  'AccessDeniedException',
  'CredentialsProviderError',
  'ExpiredToken',
  'ExpiredTokenException',
  'IncompleteSignature',
  'InvalidClientTokenId',
  'MissingAuthenticationToken',
  'NotAuthorized',
  'OptInRequired',
  'SignatureDoesNotMatch',
  'UnrecognizedClientException',
]);

function sesFailureClass(error: Error): EmailFailureClass {
  try {
    const { $metadata, $fault } = error as { $metadata?: { httpStatusCode?: unknown }; $fault?: unknown };
    const status = $metadata?.httpStatusCode;
    // Any other server error can follow a message that SES already accepted.
    if (typeof status === 'number' && status >= 500) return error.name === 'ServiceUnavailable' ? 'failover' : 'uncertain';
    if (status === 429 || SES_CREDENTIAL_ERRORS.has(error.name)) return 'failover';
    if ((typeof status === 'number' && status >= 400) || $fault === 'client') return 'never';
    return requestFailureClass(error);
  } catch {
    return 'uncertain'; // An error that cannot be read proves nothing.
  }
}

function copyList(list: string[] | undefined): string[] | undefined {
  return list === undefined ? undefined : [...list];
}

function sanitizeMimeParameter(value: string): string {
  return value.normalize('NFKC').replace(/[\u0000-\u001f\u007f"\\/;]/g, '_').slice(0, 255) || 'attachment';
}

function validateAttachmentContentType(value: string | undefined): string {
  const contentType = value || 'application/octet-stream';
  if (/[\u0000-\u001f\u007f]/.test(contentType) || !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+\/[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(contentType)) {
    throw new Error('Invalid attachment content type');
  }
  return contentType;
}

export function awsSesAdapter(config: AwsSesConfig): AwsSesAdapter {
  return new AwsSesAdapter(config);
}
