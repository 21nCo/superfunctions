// --- Configuration ---

export interface EmailConfig {
  fromEmail: string;
  fromName?: string;
  replyTo?: string;
  awsSes?: AwsSesConfig;
  resend?: ResendConfig;
  // removed internal provider config since it's passed via adapter
}

export interface AwsSesConfig {
  /** Trusted host configuration; never accept from an untrusted send request. */
  endpoint?: string;
  /** Entire single SDK operation, including reading its response. Default 30 seconds. */
  timeoutMs?: number;
  /** Response body limit before XML deserialization. Default 1 MiB. */
  maxResponseBytes?: number;
  accessKeyId: string;
  secretAccessKey: string;
  region: string;
  configurationSetName?: string;
}

export interface ResendConfig {
  apiKey: string;
  endpoint?: string;
}

export interface PushConfig {
  providers: {
    fcm?: FcmConfig;
    apns?: ApnsConfig;
  };
}

export interface FcmConfig {
  serviceAccountKey: object | string;
  projectId?: string;
}

export interface ApnsConfig {
  bundleId: string;
  keyId: string;
  teamId: string;
  key: string;
  production?: boolean;
}

export interface TemplateConfig {
    // Future template config
}

export interface SendfnOptions {
  suppressionEnabled?: boolean; // default: true
  retryAttempts?: number; // default: 3
  retryDelay?: number; // default: 1000ms
  eventTracking?: boolean; // default: true
  bulkConcurrency?: number; // default: 5
  logger?: any; // Replace with proper logger interface if needed
}

// --- Email ---

export interface SendEmailParams {
  /** Stable caller key. Reusing it returns the original transaction without another provider send. */
  idempotencyKey?: string;
  userId: string;
  from?: string;
  replyTo?: string;
  to: string | string[];
  cc?: string | string[];
  bcc?: string | string[];
  subject?: string;
  html?: string;
  text?: string;
  templateId?: string;
  templateData?: Record<string, any>;
  attachments?: Attachment[];
  headers?: Record<string, string>;
  metadata?: Record<string, any>;
  tags?: string[];
}

export interface Attachment {
  filename: string;
  content: Uint8Array | string;
  contentType?: string;
  encoding?: string;
}

export interface EmailTemplate {
  id: string;
  name: string;
  subject: string;
  html: string;
  text?: string;
  variables: string[];
  metadata?: Record<string, any>;
}

// --- SMS ---

export interface SendSmsParams {
  userId: string;
  to: string; // Phone number
  message: string;
  metadata?: Record<string, any>;
}

// --- WhatsApp ---

export interface MetaWhatsAppConfig {
  accessToken: string;
  phoneNumberId: string;
  apiVersion?: string;
  endpoint?: string;
}

export interface SendWhatsAppParams {
  userId: string;
  to: string;
  message: string;
  previewUrl?: boolean;
  metadata?: Record<string, any>;
}

// --- Push ---

export type PushDataValue = string | number | boolean;
export type PushData = Record<string, PushDataValue>;

export interface SendPushParams {
  userId: string | string[];
  title: string;
  body: string;
  data?: PushData;
  imageUrl?: string;
  badge?: number;
  sound?: string;
  priority?: 'high' | 'normal';
  ttl?: number;
  collapseKey?: string;
  category?: string;
  metadata?: Record<string, any>;
}

export interface RegisterDeviceParams {
  userId: string;
  token: string;
  platform: 'ios' | 'android' | 'web';
  appVersion?: string;
  deviceInfo?: Record<string, any>;
}

export type Platform = 'ios' | 'android' | 'web';

export type SendfnErrorDetails = Record<string, unknown>;
