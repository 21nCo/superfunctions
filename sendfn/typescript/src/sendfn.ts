import type {
  SendfnConfig,
  EmailTransaction,
  SmsTransaction,
  WhatsAppTransaction,
  PushNotification,
  DeviceToken,
  CommunicationEvent,
  SuppressionList,
  QueryEventsParams,
  SendfnClient,
  SuppressionCheckResult,
  AddSuppressionParams
} from './server-types';
import type {
  SendEmailParams,
  SendSmsParams,
  SendWhatsAppParams,
  SendPushParams,
  RegisterDeviceParams,
  EmailTemplate,
  Platform
} from './types';
import { SendfnDb, FindEventParams } from './database/sendfn-db';
import { EmailService } from './email/service';
import { AwsSesAdapter } from 'sendfn/adapters/aws-ses'; // Just for type or default? No, strictly DI now?
import type { EmailProvider } from './email/provider';
import { resolveEmailProviderList } from './email/failover';
import { TemplateEngine, TemplateRegistry } from './templates/engine';
import { PushService } from './push/service';
import { FcmProvider } from './push/fcm';
import { ApnsProvider } from './push/apns';
import type { PushProvider } from './push/provider';
import { SmsService } from './sms/service';
import type { SmsProvider } from './sms/provider';
import { WhatsAppService } from './whatsapp/service';
import type { WhatsAppProvider } from './whatsapp/provider';
import { DeviceTokenManager } from './push/device-manager';
import { EventTracker } from './events/tracker';
import { SuppressionManager } from './suppression/manager';
import { AwsSesWebhookHandler } from './events/webhook-handler';
import type { SnsMessage } from './events/aws-sns-verifier';
import { welcomeEmailTemplate, passwordResetTemplate, notificationTemplate } from './templates/defaults';
import {
  createRouter,
  BadRequestError as RouterBadRequestError,
  PayloadTooLargeError as RouterPayloadTooLargeError,
  type Middleware,
  type RouteContext,
} from '@superfunctions/http';
import { wrapWithSchema, type Adapter } from '@superfunctions/db';
import { randomUUID } from 'node:crypto';
import { getSchema } from './schema';
import {
  DatabaseError,
  EmailProviderError,
  PayloadTooLargeError,
  PushProviderError,
  SendfnError,
  SmsProviderError,
  SuppressionError,
  TemplateError,
  ValidationError,
  WhatsAppProviderError,
} from 'sendfn/errors';

type SendfnErrorConstructor = new (message: string, options?: { cause?: unknown }) => SendfnError;

interface CanonicalMeta {
  requestId: string;
  version: 'v0';
}

// Fits the 10 MiB of attachments that SES takes (about 13.4 MiB as base64) with the message text.
const DEFAULT_MAX_BODY_BYTES = 16 * 1024 * 1024;

const BODY_VALIDATION_MESSAGE = 'Request body failed validation';

const SUPPORTED_PUSH_PLATFORMS = ['ios', 'android', 'web'] as const;

async function parseJsonBody<T = unknown>(ctx: Pick<RouteContext, 'json'>): Promise<T> {
  try {
    return await ctx.json<T>();
  } catch (error) {
    throwIfTooLarge(error);
    throw new ValidationError('Request body must be valid JSON', {
      code: 'SENDFN_VALIDATION_ERROR', retryable: false, cause: error,
    });
  }
}

/** Reported as a body failure, also on a route whose other validation errors are about the query. */
class UnreadableBodyError extends ValidationError {
  constructor(options: { cause?: unknown } = {}) {
    const reason = 'Request body could not be read';
    super(reason, { details: { reason }, ...options });
  }
}

/** Applies the size limit on a route that takes no body. A body of unknown size is refused. */
async function enforceBodyLimit(ctx: Pick<RouteContext, 'text'>): Promise<void> {
  try {
    await ctx.text();
  } catch (error) {
    throwIfTooLarge(error);
    throw new UnreadableBodyError({ cause: error });
  }
}

/** The router's own 413 error, answered in the SendFn envelope when middleware lets it through to the router. */
class EnvelopedPayloadTooLargeError extends RouterPayloadTooLargeError {
  constructor(error: RouterPayloadTooLargeError, private readonly requestId: string) {
    super(error.message, error.code);
  }

  override toResponse(): Response {
    const { code, message, retryable } = new PayloadTooLargeError(this.message);
    return buildErrorResponse({ code, message, retryable }, this.requestId, this.statusCode);
  }
}

/** A body that cannot be read any more, answered in the SendFn envelope when middleware lets it through to the router. */
class EnvelopedUnreadableBodyError extends RouterBadRequestError {
  constructor(private readonly requestId: string) {
    super('Request body could not be read', 'SENDFN_VALIDATION_ERROR');
  }

  override toResponse(): Response {
    const { code, details, retryable } = new UnreadableBodyError();
    return buildErrorResponse({ code, message: BODY_VALIDATION_MESSAGE, retryable, details }, this.requestId, this.statusCode);
  }
}

/**
 * Refuses a body that was read from outside the route context: it is incomplete, even when the rest parses.
 * A body read through the context is cached there, so middleware and the handler can share it.
 * A body over the limit, or one whose stream fails, gets the SendFn envelope, also when middleware is the first to read it.
 */
const guardBodyReads: Middleware = (req, ctx, next) => {
  let readByContext = false;
  const readText = ctx.text;
  const guard = <T>(read: () => Promise<T>) => async (): Promise<T> => {
    if (!readByContext && (req.bodyUsed || req.body?.locked)) {
      throw new EnvelopedUnreadableBodyError(createRequestId(req));
    }
    readByContext = true;
    try {
      return await read();
    } catch (error) {
      if (error instanceof RouterPayloadTooLargeError) {
        throw new EnvelopedPayloadTooLargeError(error, createRequestId(req));
      }
      // All readers share one buffered body, so its text fails only when the stream did, not when parsing did.
      await readText().catch(() => {
        throw new EnvelopedUnreadableBodyError(createRequestId(req));
      });
      throw error;
    }
  };
  ctx.json = guard(ctx.json) as RouteContext['json'];
  ctx.text = guard(ctx.text);
  ctx.formData = guard(ctx.formData);
  return next();
};

function throwIfTooLarge(error: unknown): void {
  if (error instanceof RouterPayloadTooLargeError) {
    throw new PayloadTooLargeError(error.message, { cause: error });
  }
}

function resolveMaxBodyBytes(value: number = DEFAULT_MAX_BODY_BYTES): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new ValidationError('`apiConfig.maxBodyBytes` must be a positive whole number of bytes');
  }
  return value;
}

function isPlatform(value: string): value is Platform {
  return (SUPPORTED_PUSH_PLATFORMS as readonly string[]).includes(value);
}

function validateSmsParams(value: unknown): SendSmsParams {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new ValidationError('SMS request body must be a JSON object');
  }
  const input = value as Record<string, unknown>;
  for (const field of ['userId', 'to', 'message'] as const) {
    if (typeof input[field] !== 'string' || input[field].trim().length === 0) {
      throw new ValidationError(`\`${field}\` must be a non-empty string`);
    }
  }
  if (input.metadata !== undefined && (!input.metadata || typeof input.metadata !== 'object' || Array.isArray(input.metadata))) {
    throw new ValidationError('`metadata` must be a JSON object');
  }
  return {
    userId: input.userId as string,
    to: input.to as string,
    message: input.message as string,
    metadata: input.metadata as Record<string, unknown> | undefined,
  };
}

function createRequestId(request: Request): string {
  return request.headers.get('x-request-id') ?? `req_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
}

function trackInitialization(initialization: Promise<void>): Promise<void> {
  void initialization.catch(() => undefined);
  return initialization;
}

function buildSuccessResponse(data: unknown, requestId: string, status = 200): Response {
  return Response.json(
    {
      ok: true,
      data,
      error: null,
      meta: {
        requestId,
        version: 'v0',
      } satisfies CanonicalMeta,
    },
    { status }
  );
}

function buildErrorResponse(
  error: {
    code: string;
    message: string;
    retryable: boolean;
    details?: Record<string, unknown>;
  },
  requestId: string,
  status: number
): Response {
  return Response.json(
    {
      ok: false,
      data: null,
      error,
      meta: {
        requestId,
        version: 'v0',
      } satisfies CanonicalMeta,
    },
    { status }
  );
}

export class Sendfn implements SendfnClient {
  private emailService?: EmailService;
  private smsService?: SmsService;
  private whatsappService?: WhatsAppService;
  private pushService: PushService;
  private eventTracker: EventTracker;
  private suppressionManager: SuppressionManager;
  private templateRegistry: TemplateRegistry;
  private deviceManager: DeviceTokenManager;
  private awsSesWebhookHandler: AwsSesWebhookHandler;
  private db: SendfnDb;
  private databaseAdapter: Adapter;
  private emailProvider?: EmailProvider;
  private smsProvider?: SmsProvider;
  private whatsappProvider?: WhatsAppProvider;
  private pushProviders = new Map<Platform, PushProvider>();
  private emailInitialization: Promise<void> = Promise.resolve();
  private smsInitialization: Promise<void> = Promise.resolve();
  private whatsappInitialization: Promise<void> = Promise.resolve();
  private pushInitialization: Promise<void> = Promise.resolve();
  private closed = false;
  private readonly maxBodyBytes: number;

  public router: any;

  constructor(private config: SendfnConfig) {
    this.maxBodyBytes = resolveMaxBodyBytes(config.apiConfig?.maxBodyBytes);
    const configuredPushProviders = config.pushProviders ?? {};
    const unsupportedPushPlatforms = Object.keys(configuredPushProviders).filter(
      (platform) => !isPlatform(platform)
    );
    if (unsupportedPushPlatforms.length > 0) {
      throw new ValidationError(
        `Unsupported push provider platform${unsupportedPushPlatforms.length === 1 ? '' : 's'}: ${unsupportedPushPlatforms.join(', ')}`
      );
    }

    // Initialize Database Wrapper
    this.databaseAdapter = config.database;
    this.db = new SendfnDb(wrapWithSchema(config.database, getSchema()));

    // Dependencies
    const templateEngine = new TemplateEngine();
    this.templateRegistry = new TemplateRegistry();

    // Register default templates
    this.templateRegistry.register(welcomeEmailTemplate);
    this.templateRegistry.register(passwordResetTemplate);
    this.templateRegistry.register(notificationTemplate);

    this.suppressionManager = new SuppressionManager(this.db, {
        enabled: config.options?.suppressionEnabled ?? true
    });

    this.eventTracker = new EventTracker(this.db);

    this.deviceManager = new DeviceTokenManager(this.db);

    // Initialize Email Service if Provider is provided
    const emailProviders = resolveEmailProviderList(config);
    if (emailProviders) {
        // Each provider is initialized when a message first reaches it, so a failure moves on to the next one.
        this.emailService = new EmailService(
            emailProviders[0]!,
            this.db,
            templateEngine,
            this.templateRegistry,
            config.email || { fromEmail: 'noreply@example.com' },
            config.options || {},
            { providers: emailProviders, failoverOnUncertain: config.failoverOnUncertain === true }
        );
    } else if (config.emailProvider) {
        this.emailProvider = config.emailProvider;
        this.emailInitialization = trackInitialization(config.emailProvider.initialize());

        this.emailService = new EmailService(
            config.emailProvider,
            this.db,
            templateEngine,
            this.templateRegistry,
            config.email || { fromEmail: 'noreply@example.com' } as any, // Only need config if we use defaults inside service
            config.options || {}
        );
    } else if (config.email?.awsSes) {
        // Backwards compatibility / ease of use: if awsSes config present but no provider passed, create default
        const provider = new AwsSesAdapter(config.email.awsSes);
        this.emailProvider = provider;
        this.emailInitialization = trackInitialization(provider.initialize());
        this.emailService = new EmailService(
            provider,
            this.db,
            templateEngine,
            this.templateRegistry,
            config.email,
            config.options || {}
        );
    }

    // Initialize SMS Service if Provider is provided
    if (config.smsProvider) {
        this.smsProvider = config.smsProvider;
        this.smsInitialization = trackInitialization(config.smsProvider.initialize());

        this.smsService = new SmsService(
            config.smsProvider,
            this.db,
            config.options || {}
        );
    }

    // Initialize WhatsApp Service if Provider is provided
    if (config.whatsappProvider) {
        this.whatsappProvider = config.whatsappProvider;
        this.whatsappInitialization = trackInitialization(config.whatsappProvider.initialize());

        this.whatsappService = new WhatsAppService(
            config.whatsappProvider,
            this.db,
            config.options || {}
        );
    }

    // Initialize Push Providers
    const pushProvidersToInitialize = new Map<Platform, PushProvider>();

    for (const platform of SUPPORTED_PUSH_PLATFORMS) {
        const provider = configuredPushProviders[platform];
        if (provider) {
            pushProvidersToInitialize.set(platform, provider);
        }
    }

    // Create FCM after the other providers: it registers a global Firebase app, which the catch below deletes if a later step fails.
    let fcmProvider: FcmProvider | undefined;
    if (!pushProvidersToInitialize.has('ios') && config.push?.providers.apns) {
        pushProvidersToInitialize.set('ios', new ApnsProvider(config.push.providers.apns));
    }
    if (config.push?.providers.fcm && (!pushProvidersToInitialize.has('android') || !pushProvidersToInitialize.has('web'))) {
        fcmProvider = new FcmProvider(config.push.providers.fcm);
        if (!pushProvidersToInitialize.has('android')) {
          pushProvidersToInitialize.set('android', fcmProvider);
        }
        if (!pushProvidersToInitialize.has('web')) {
          pushProvidersToInitialize.set('web', fcmProvider);
        }
    }

    try {
      for (const [platform, provider] of pushProvidersToInitialize) {
          this.pushProviders.set(platform, provider);
      }
      this.pushInitialization = trackInitialization(Promise.all(
        [...new Set(pushProvidersToInitialize.values())].map((provider) => provider.initialize())
      ).then(() => undefined));

      this.pushService = new PushService(
          this.pushProviders,
          this.db,
          this.deviceManager,
          config.options || {}
      );

      this.awsSesWebhookHandler = new AwsSesWebhookHandler(
          this.db,
          this.suppressionManager,
          {
            logger: this.config.options?.logger,
            verifier: this.config.awsSns
              ? AwsSesWebhookHandler.createVerifier({
                  topicArns: this.config.awsSns.topicArns,
                  maxAgeMs: this.config.awsSns.maxAgeMs,
                })
              : undefined,
          }
      );

      if (config.enableApi) {
          this.initializeRouter();
      }
    } catch (error) {
      const provider = fcmProvider;
      if (provider) {
        void provider.close().catch(() => provider.close()).catch(() => undefined);
      }
      throw error;
    }
  }

  private initializeRouter() {
      const adminKey = this.config.apiConfig?.adminKey;
      const adminAuthMiddleware = async (req: Request, _ctx: any, next: () => Promise<Response>) => {
          const requestId = createRequestId(req);
          const authHeader = req.headers.get('authorization');
          const token = authHeader?.replace(/^Bearer\s+/i, '');

          if (!adminKey || token !== adminKey) {
              return buildErrorResponse(
                {
                  code: 'SENDFN_UNAUTHORIZED',
                  message: 'Unauthorized',
                  retryable: false,
                },
                requestId,
                401
              );
          }

          return next();
      };

      const withEnvelope = async <T>(
        req: Request,
        operation: () => Promise<T>,
        options: { successStatus?: number; validationMessage?: string; requestId?: string } = {}
      ): Promise<Response> => {
        const requestId = options.requestId ?? createRequestId(req);

        try {
          const data = await operation();
          return buildSuccessResponse(data, requestId, options.successStatus ?? 200);
        } catch (error) {
          if (error instanceof ValidationError) {
            return buildErrorResponse(
              {
                code: error.code,
                message: error instanceof UnreadableBodyError
                  ? BODY_VALIDATION_MESSAGE
                  : options.validationMessage ?? BODY_VALIDATION_MESSAGE,
                retryable: error.retryable,
                details: error.details,
              },
              requestId,
              400
            );
          }

          if (error instanceof SendfnError) {
            const status =
              error.code === 'SENDFN_UNAUTHORIZED'
                ? 401
                : error.code === 'SENDFN_WEBHOOK_SIGNATURE_INVALID' || error.code === 'SENDFN_WEBHOOK_MESSAGE_INVALID'
                  ? 400
                  : error.code === 'SENDFN_VALIDATION_ERROR'
                    ? 400
                    : error instanceof PayloadTooLargeError
                      ? 413
                      : 500;

            return buildErrorResponse(
              {
                code: error.code,
                message: error.code === 'SENDFN_VALIDATION_ERROR'
                  ? options.validationMessage ?? 'Request body failed validation'
                  : error.message,
                retryable: error.retryable,
                details: error.details,
              },
              requestId,
              status
            );
          }

          return buildErrorResponse(
            {
              code: 'SENDFN_INTERNAL_ERROR',
              message: 'Internal Server Error',
              retryable: false,
            },
            requestId,
            500
          );
        }
      };

      const adminRouteMiddleware = [adminAuthMiddleware];

      this.router = createRouter({
          maxBodyBytes: this.maxBodyBytes,
          // First, so that it also covers middleware that the host adds with router.use().
          middleware: [guardBodyReads],
          routes: [
              // POST /email
              {
                  method: 'POST',
                  path: '/email',
                  middleware: adminRouteMiddleware,
                  handler: async (req: Request, ctx: any) =>
                    withEnvelope(
                      req,
                      async () => this.email(await parseJsonBody(ctx) as SendEmailParams),
                      { successStatus: 201, validationMessage: 'Request body failed validation' }
                    )
              },
              // POST /sms
              {
                  method: 'POST',
                  path: '/sms',
                  middleware: adminRouteMiddleware,
                  handler: async (req: Request, ctx: any) =>
                    withEnvelope(
                      req,
                      async () => this.sms(validateSmsParams(await parseJsonBody(ctx))),
                      { successStatus: 201, validationMessage: 'Request body failed validation' }
                    )
              },
              // POST /whatsapp
              {
                  method: 'POST',
                  path: '/whatsapp',
                  middleware: adminRouteMiddleware,
                  handler: async (req: Request, ctx: any) =>
                    withEnvelope(
                      req,
                      async () => this.whatsapp(await parseJsonBody(ctx) as SendWhatsAppParams),
                      { successStatus: 201, validationMessage: 'Request body failed validation' }
                    )
              },
              // POST /push
              {
                  method: 'POST',
                  path: '/push',
                  middleware: adminRouteMiddleware,
                  handler: async (req: Request, ctx: any) =>
                    withEnvelope(
                      req,
                      async () => this.push(await parseJsonBody(ctx) as SendPushParams),
                      { successStatus: 201, validationMessage: 'Request body failed validation' }
                    )
              },
              // POST /devices
              {
                  method: 'POST',
                  path: '/devices',
                  middleware: adminRouteMiddleware,
                  handler: async (req: Request, ctx: any) =>
                    withEnvelope(
                      req,
                      async () => this.registerDevice(await parseJsonBody(ctx) as RegisterDeviceParams),
                      { successStatus: 201, validationMessage: 'Request body failed validation' }
                    )
              },
              // GET /devices?userId=...&platform=...
              {
                  method: 'GET',
                  path: '/devices',
                  middleware: adminRouteMiddleware,
                  handler: async (req: Request, ctx: any) =>
                    withEnvelope(req, async () => {
                      await enforceBodyLimit(ctx);
                      const userId = ctx.query.get('userId');
                      const platform = ctx.query.get('platform');

                      if (!userId?.trim()) {
                        throw new ValidationError('`userId` query parameter is required');
                      }

                      if (platform !== null && !isPlatform(platform)) {
                        throw new ValidationError('`platform` must be ios, android, or web');
                      }

                      return {
                        devices: await this.getDevices(userId.trim(), platform ?? undefined),
                      };
                    }, { validationMessage: 'Request query failed validation' })
              },
              // POST /devices/refresh
              {
                  method: 'POST',
                  path: '/devices/refresh',
                  middleware: adminRouteMiddleware,
                  handler: async (req: Request, ctx: any) =>
                    withEnvelope(
                      req,
                      async () => {
                        const body = await parseJsonBody(ctx);

                        if (!body || typeof body !== 'object' || Array.isArray(body)) {
                          throw new ValidationError('Request body must be a JSON object');
                        }

                        const refresh = body as Record<string, unknown>;
                        return this.refreshDeviceToken(
                          refresh.oldToken as string,
                          refresh.newToken as string,
                          refresh.userId as string,
                          refresh.platform as Platform
                        );
                      },
                      { validationMessage: 'Request body failed validation' }
                    )
              },
              // DELETE /devices?token=...
              {
                  method: 'DELETE',
                  path: '/devices',
                  middleware: adminRouteMiddleware,
                  handler: async (req: Request, ctx: any) =>
                    withEnvelope(req, async () => {
                      await enforceBodyLimit(ctx);
                      const token = ctx.query.get('token');

                      if (!token) {
                        throw new ValidationError('`token` query parameter is required');
                      }

                      await this.deactivateDevice(token);
                      return { deactivated: true };
                    }, { validationMessage: 'Request query failed validation' })
              },
              // GET /events
              {
                  method: 'GET',
                  path: '/events',
                  middleware: adminRouteMiddleware,
                  handler: async (req: Request, ctx: any) =>
                    withEnvelope(req, async () => {
                      await enforceBodyLimit(ctx);
                      const params = {
                          referenceId: ctx.query.get('referenceId') || undefined,
                          referenceType: ctx.query.get('referenceType') as any || undefined,
                          providerMessageId: ctx.query.get('providerMessageId') || undefined,
                          provider: ctx.query.get('provider') || undefined,
                          userId: ctx.query.get('userId') || undefined,
                          eventType: ctx.query.get('eventType') || undefined,
                          startAt: ctx.query.get('startAt') ? new Date(ctx.query.get('startAt')) : undefined,
                          endAt: ctx.query.get('endAt') ? new Date(ctx.query.get('endAt')) : undefined,
                          limit: ctx.query.get('limit') ? Number(ctx.query.get('limit')) : undefined,
                          offset: ctx.query.get('offset') ? Number(ctx.query.get('offset')) : undefined,
                      };
                      return { events: await this.queryEvents(params) };
                    })
              },
              ...(this.hasAuthorizedAwsSnsTopics() ? [{
                  method: 'POST' as const,
                  path: '/webhooks/aws-ses',
                  handler: async (req: Request, ctx: any) => {
                    const requestId = createRequestId(req);
                    return withEnvelope(
                      req,
                      async () =>
                        this.awsSesWebhookHandler.handleSnsNotification(await parseJsonBody<SnsMessage>(ctx), {
                          requestId,
                        }),
                      { requestId }
                    );
                  }
              }] : [])
          ]
      });
  }

  private async withTypedError<T>(
    operation: () => Promise<T>,
    ErrorClass: SendfnErrorConstructor
  ): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      if (error instanceof SendfnError) {
        throw error;
      }

      throw new ErrorClass(
        error instanceof Error ? error.message : 'Unexpected sendfn error',
        { cause: error }
      );
    }
  }

  // Email methods
  async email(params: SendEmailParams): Promise<EmailTransaction> {
    if (!this.emailService) {
        throw new EmailProviderError("Email provider not configured");
    }
    return this.withTypedError(async () => {
      // A list has none: its service has to know of the send before a close() that follows.
      if (this.emailProvider) await this.emailInitialization;
      return this.emailService!.sendEmail(params);
    }, EmailProviderError);
  }

  async bulkEmail(recipients: SendEmailParams[]): Promise<EmailTransaction[]> {
    if (!this.emailService) {
        throw new EmailProviderError("Email provider not configured");
    }
    return this.withTypedError(async () => {
      if (this.emailProvider) await this.emailInitialization;
      return this.emailService!.sendBulkEmail(recipients);
    }, EmailProviderError);
  }

  // SMS methods
  async sms(params: SendSmsParams): Promise<SmsTransaction> {
      if (!this.smsService) {
          throw new SmsProviderError("SMS provider not configured");
      }
      return this.withTypedError(async () => {
        await this.smsInitialization;
        return this.smsService!.sendSms(params);
      }, SmsProviderError);
  }

  // WhatsApp methods
  async whatsapp(params: SendWhatsAppParams): Promise<WhatsAppTransaction> {
      if (!this.whatsappService) {
          throw new WhatsAppProviderError("WhatsApp provider not configured");
      }
      return this.withTypedError(async () => {
        await this.whatsappInitialization;
        return this.whatsappService!.sendWhatsApp(params);
      }, WhatsAppProviderError);
  }

  // Push methods
  async push(params: SendPushParams): Promise<PushNotification> {
    return this.withTypedError(async () => {
      await this.pushInitialization;
      return this.pushService.sendPush(params);
    }, PushProviderError);
  }

  async bulkPush(notifications: SendPushParams[]): Promise<PushNotification[]> {
    return this.withTypedError(async () => {
      await this.pushInitialization;
      return this.pushService.sendBulkPush(notifications);
    }, PushProviderError);
  }

  // Device management
  async registerDevice(params: RegisterDeviceParams): Promise<DeviceToken> {
    return this.withTypedError(() => this.deviceManager.registerDevice(params), DatabaseError);
  }

  async getDevices(
    userId: string,
    platform?: Platform
  ): Promise<DeviceToken[]> {
    return this.withTypedError(() => this.deviceManager.getActiveDevices(userId, platform), DatabaseError);
  }

  async deactivateDevice(token: string): Promise<void> {
    return this.withTypedError(() => this.deviceManager.deactivateTokens([token]), DatabaseError);
  }

  async refreshDeviceToken(
    oldToken: string,
    newToken: string,
    userId: string,
    platform: Platform
  ): Promise<DeviceToken> {
    return this.withTypedError(
      () => this.deviceManager.refreshDeviceToken(oldToken, newToken, userId, platform),
      DatabaseError
    );
  }

  async cleanupInactiveDevices(olderThan: Date): Promise<number> {
    return this.withTypedError(
      () => this.deviceManager.cleanupInactiveDevices(olderThan),
      DatabaseError
    );
  }

  // Template management
  async registerTemplate(template: EmailTemplate): Promise<void> {
    try {
      this.templateRegistry.register(template);
    } catch (error) {
      if (error instanceof SendfnError) {
        throw error;
      }
      throw new TemplateError(
        error instanceof Error ? error.message : 'Unexpected template error',
        { cause: error }
      );
    }
  }

  async getTemplate(templateId: string): Promise<EmailTemplate | undefined> {
    return this.templateRegistry.get(templateId);
  }

  async listTemplates(): Promise<EmailTemplate[]> {
    return this.templateRegistry.list();
  }

  // Event queries
  async getEmailEvents(transactionId: string): Promise<CommunicationEvent[]> {
    return this.withTypedError(() => this.eventTracker.getEvents(transactionId, "email"), DatabaseError);
  }

  async getPushEvents(notificationId: string): Promise<CommunicationEvent[]> {
    return this.withTypedError(() => this.eventTracker.getEvents(notificationId, "push"), DatabaseError);
  }

  async getSmsEvents(transactionId: string): Promise<CommunicationEvent[]> {
      return this.withTypedError(() => this.eventTracker.getEvents(transactionId, "sms"), DatabaseError);
  }

  async getWhatsAppEvents(transactionId: string): Promise<CommunicationEvent[]> {
      return this.withTypedError(() => this.eventTracker.getEvents(transactionId, "whatsapp"), DatabaseError);
  }

  async queryEvents(params: QueryEventsParams): Promise<CommunicationEvent[]> {
    return this.withTypedError(
      () => this.eventTracker.queryEvents(params as FindEventParams),
      DatabaseError
    );
  }

  // Suppression management
  async checkSuppressionList(email: string): Promise<SuppressionCheckResult> {
    return this.withTypedError(() => this.suppressionManager.checkSuppression(email), SuppressionError);
  }

  async addToSuppressionList(
    params: AddSuppressionParams
  ): Promise<SuppressionList> {
    return this.withTypedError(() => this.suppressionManager.addToSuppressionList(params), SuppressionError);
  }

  async bulkAddToSuppressionList(entries: AddSuppressionParams[]): Promise<void> {
    return this.withTypedError(
      () => this.suppressionManager.bulkAddToSuppressionList(entries),
      SuppressionError
    );
  }

  async exportSuppressionList(limit = 1000, offset = 0): Promise<SuppressionList[]> {
    return this.withTypedError(
      () => this.suppressionManager.exportSuppressionList(limit, offset),
      SuppressionError
    );
  }

  async removeFromSuppressionList(email: string): Promise<void> {
    return this.withTypedError(() => this.suppressionManager.removeFromSuppressionList(email), SuppressionError);
  }

  // Webhooks
  getWebhookHandlers() {
    if (!this.hasAuthorizedAwsSnsTopics()) {
      throw new ValidationError('Configure at least one `awsSns.topicArns` entry before exposing AWS SES webhooks');
    }
    return {
      awsSes: this.awsSesWebhookHandler,
    };
  }

  private hasAuthorizedAwsSnsTopics(): boolean {
    return this.config.awsSns?.topicArns.some((topicArn) => typeof topicArn === 'string' && topicArn.trim().length > 0) === true;
  }

  async close(): Promise<void> {
    if (this.closed) {
      return;
    }

    const resources = new Set<{
      close?: () => Promise<void>;
    }>();

    if (this.emailProvider) {
      resources.add(this.emailProvider);
    } else if (this.emailService) {
      // With a list, the service finishes its running sends and closes every provider.
      resources.add(this.emailService);
    }
    if (this.smsProvider) {
      resources.add(this.smsProvider);
    }
    if (this.whatsappProvider) {
      resources.add(this.whatsappProvider);
    }
    for (const provider of this.pushProviders.values()) {
      resources.add(provider);
    }
    resources.add(this.databaseAdapter);

    for (const resource of resources) {
      if (typeof resource.close === 'function') {
        await resource.close();
      } else if ('$disconnect' in resource && typeof resource.$disconnect === 'function') {
        await resource.$disconnect();
      }
    }

    this.closed = true;
  }
}

export function createSendFn(config: SendfnConfig): Sendfn {
  return new Sendfn(config);
}

export function sendFn(config: SendfnConfig): Sendfn {
  return createSendFn(config);
}

export function sendfn(config: SendfnConfig): Sendfn {
  return createSendFn(config);
}
