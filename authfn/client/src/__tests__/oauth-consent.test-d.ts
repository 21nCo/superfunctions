import { expectTypeOf, it } from 'vitest';
import {
  createAuthFnClient,
  createAuthFnRegionalClient,
  type AuthFnClient,
  type AuthFnOAuthConsentClient
} from '../index.js';

it('keeps existing client implementations assignable without OAuth consent methods', () => {
  type ExistingClient = Omit<AuthFnClient, keyof AuthFnOAuthConsentClient>;
  expectTypeOf<ExistingClient>().toExtend<AuthFnClient>();
  expectTypeOf<ReturnType<typeof createAuthFnClient>>().toExtend<AuthFnOAuthConsentClient>();
  expectTypeOf<ReturnType<typeof createAuthFnRegionalClient>>().toExtend<AuthFnOAuthConsentClient>();
});
