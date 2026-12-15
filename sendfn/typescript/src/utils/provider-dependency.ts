import { createRequire } from 'node:module';
import { SendFnProviderDependencyError } from '../errors';

interface ProviderSdk {
  '@aws-sdk/client-ses': typeof import('@aws-sdk/client-ses');
  apns2: typeof import('apns2');
  'firebase-admin': typeof import('firebase-admin');
}

export function loadProviderSdk<Name extends keyof ProviderSdk>(name: Name): ProviderSdk[Name] {
  const require = createRequire(__filename);
  let entry: string;
  try {
    entry = require.resolve(name);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'MODULE_NOT_FOUND') throw error;
    throw new SendFnProviderDependencyError(name, error);
  }
  return require(entry) as ProviderSdk[Name];
}
