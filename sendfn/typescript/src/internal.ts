/** @internal Portable helpers for SendFn packages. Application code should use the public APIs. */
export { isBareEmail } from './email/address';
export { assertCustomEmailHeaders } from './email/headers';
export { TemplateEngine, TemplateRegistry } from './templates/engine';
export { mapWithConcurrency, resolveConcurrency } from './utils/concurrency';
export {
  createEmailFailoverRunner,
  resolveEmailProviderList,
  type EmailFailoverOptions,
  type EmailFailoverRunner,
  type EmailProviderSelection,
} from './email/failover';
