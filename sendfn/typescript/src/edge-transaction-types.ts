import type { EmailSendAttempt } from './email/provider';

// Edge declarations describe the records without requiring the server schema library.
export type EdgeEmailTransaction = {
  id: string;
  userId: string;
  to: string | string[];
  from: string;
  subject: string;
  templateId: string | null;
  templateData: Record<string, any> | null;
  provider: string;
  /** Providers tried, in order, when the client has an ordered provider list. */
  attempts?: EmailSendAttempt[];
  providerMessageId: string | null;
  status: 'pending' | 'sent' | 'delivered' | 'bounced' | 'complained' | 'failed';
  sentAt: Date | null;
  deliveredAt: Date | null;
  bouncedAt: Date | null;
  complainedAt: Date | null;
  metadata: Record<string, any>;
  createdAt: Date;
  updatedAt: Date;
};

export type EdgeWhatsAppTransaction = {
  id: string;
  userId: string;
  to: string;
  message: string;
  provider: string;
  providerMessageId: string | null;
  status: 'pending' | 'sent' | 'delivered' | 'failed';
  sentAt: Date | null;
  metadata: Record<string, any>;
  createdAt: Date;
  updatedAt: Date;
};
