/**
 * Types of `sendfn/authfn` for CommonJS. AuthFn and the delivery package are ESM
 * only, so a CommonJS declaration reads the ES module one with an explicit
 * resolution mode. It is written by hand because the declaration bundler drops
 * that mode. Keep its exports in step with `authfn.ts`.
 */
export type { AuthFnOtpDeliveryOptions } from '../dist/authfn.mjs' with { 'resolution-mode': 'import' };
export declare const createAuthFnOtpDelivery: typeof import('../dist/authfn.mjs', {
  with: { 'resolution-mode': 'import' }
}).createAuthFnOtpDelivery;
