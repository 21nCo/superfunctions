import { AdapterErrorCode } from '@superfunctions/db';

export function isAdapterNotFoundError(error: unknown): boolean {
  return typeof error === 'object' && error !== null &&
    'code' in error && error.code === AdapterErrorCode.NOT_FOUND;
}
