import type { EmailSendAttempt } from './email/provider';
import type { SendfnErrorDetails } from './types';

export interface SendfnErrorOptions {
  code?: string;
  retryable?: boolean;
  details?: SendfnErrorDetails;
  cause?: unknown;
}

export class SendfnError extends Error {
  readonly code: string;
  readonly retryable: boolean;
  readonly details?: SendfnErrorDetails;

  constructor(message: string, options: SendfnErrorOptions = {}) {
    super(message);
    this.name = new.target.name;
    this.code = options.code ?? 'SENDFN_ERROR';
    this.retryable = options.retryable ?? false;
    this.details = options.details;
    Object.setPrototypeOf(this, new.target.prototype);

    if (options.cause !== undefined) {
      (this as Error & { cause?: unknown }).cause = options.cause;
    }
  }
}

export class SendFnProviderDependencyError extends SendfnError {
  /** `missingSubpath` names an entry point (for example `firebase-admin/app`) that could not be loaded. */
  constructor(readonly packageName: string, cause: unknown, missingSubpath?: string) {
    const install = `npm install ${packageName}`;
    let message = `Install ${packageName} to use this SendFn provider (${install}).`;
    if (missingSubpath) {
      const code = (cause as NodeJS.ErrnoException | undefined)?.code;
      message = code === 'MODULE_NOT_FOUND'
        ? `Cannot find the ${missingSubpath} entry point, which this SendFn provider needs. Install or upgrade to a supported version of ${packageName} (${install}).`
        : `The installed ${packageName} has no ${missingSubpath} entry point, which this SendFn provider needs. Install a supported version of ${packageName}.`;
    }
    super(message, {
      code: 'SENDFN_PROVIDER_DEPENDENCY_MISSING',
      cause,
    });
  }
}

export interface EmailProviderErrorOptions extends SendfnErrorOptions {
  attempts?: readonly EmailSendAttempt[];
}

export class EmailProviderError extends SendfnError {
  /** Providers tried, in order, when the client has an ordered provider list. */
  readonly attempts?: readonly EmailSendAttempt[];

  constructor(message: string, options: EmailProviderErrorOptions = {}) {
    super(message, {
      code: 'SENDFN_EMAIL_PROVIDER_ERROR',
      retryable: true,
      ...options,
    });
    this.attempts = options.attempts;
  }
}

export class PushProviderError extends SendfnError {
  constructor(message: string, options: SendfnErrorOptions = {}) {
    super(message, {
      code: 'SENDFN_PUSH_PROVIDER_ERROR',
      retryable: true,
      ...options,
    });
  }
}

export class SmsProviderError extends SendfnError {
  constructor(message: string, options: SendfnErrorOptions = {}) {
    super(message, {
      code: 'SENDFN_SMS_PROVIDER_ERROR',
      retryable: true,
      ...options,
    });
  }
}

export class WhatsAppProviderError extends SendfnError {
  constructor(message: string, options: SendfnErrorOptions = {}) {
    super(message, {
      code: 'SENDFN_WHATSAPP_PROVIDER_ERROR',
      retryable: true,
      ...options,
    });
  }
}

export class SuppressionError extends SendfnError {
  constructor(message: string, options: SendfnErrorOptions = {}) {
    super(message, {
      code: 'SENDFN_SUPPRESSION_ERROR',
      retryable: false,
      ...options,
    });
  }
}

export class TemplateError extends SendfnError {
  constructor(message: string, options: SendfnErrorOptions = {}) {
    super(message, {
      code: 'SENDFN_TEMPLATE_ERROR',
      retryable: false,
      ...options,
    });
  }
}

export class DatabaseError extends SendfnError {
  constructor(message: string, options: SendfnErrorOptions = {}) {
    super(message, {
      code: 'SENDFN_DATABASE_ERROR',
      retryable: true,
      ...options,
    });
  }
}

export class PayloadTooLargeError extends SendfnError {
  constructor(message: string, options: SendfnErrorOptions = {}) {
    super(message, {
      code: 'SENDFN_PAYLOAD_TOO_LARGE',
      retryable: false,
      ...options,
    });
  }
}

export class ValidationError extends SendfnError {
  constructor(message: string, options: SendfnErrorOptions = {}) {
    super(message, {
      code: 'SENDFN_VALIDATION_ERROR',
      retryable: false,
      ...options,
    });
  }
}
