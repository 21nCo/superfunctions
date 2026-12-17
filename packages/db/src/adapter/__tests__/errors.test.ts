import { expect, it } from 'vitest';
import { AdapterError, AdapterErrorCode } from '../errors.js';

it('preserves the native cause property descriptor when a cause is supplied', () => {
  const cause = new Error('connection closed');
  const error = new AdapterError(AdapterErrorCode.CONNECTION_FAILED, 'connection failed', { cause });

  expect(error.cause).toBe(cause);
  expect(Object.getOwnPropertyDescriptor(error, 'cause')).toEqual({
    value: cause,
    writable: true,
    configurable: true,
    enumerable: false,
  });
});

it('omits the cause property when the cause is undefined', () => {
  const error = new AdapterError(AdapterErrorCode.CONNECTION_FAILED, 'connection failed', { cause: undefined });

  expect(Object.hasOwn(error, 'cause')).toBe(false);
});
