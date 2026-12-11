import { z } from 'zod';

export const NETWORK_REQUEST_EVENT_TYPE = 'network-request';
export const NETWORK_CAPTURE_PARTIAL_EVENT_TYPE = 'network-capture-partial';

const networkRequestFields = {
  ts: z.iso.datetime(),
  source: z.literal('browser'),
  type: z.literal(NETWORK_REQUEST_EVENT_TYPE),
  url: z.string(),
  method: z.string().min(1),
  resourceType: z.string().min(1),
  captureSource: z.literal('chromium-cdp').optional(),
  pageUrl: z.string(),
  startedAt: z.iso.datetime(),
  durationMs: z.number().nonnegative(),
  responseBodySize: z.number().int().nonnegative().optional(),
  redirectedFromUrl: z.string().optional(),
};

export const networkRequestEventSchema = z.union([
  z.strictObject({ ...networkRequestFields, status: z.number().int().nonnegative() }),
  z.strictObject({
    ...networkRequestFields,
    status: z.number().int().nonnegative().optional(),
    failureText: z.string().min(1),
    interrupted: z.literal(true).optional(),
  }),
  z.strictObject({ ...networkRequestFields, outcomeUnavailable: z.literal(true) }),
]);

export type NetworkRequestEvent = z.infer<typeof networkRequestEventSchema>;

const networkCapturePartialFields = {
  ts: z.iso.datetime(),
  source: z.literal('browser'),
  type: z.literal(NETWORK_CAPTURE_PARTIAL_EVENT_TYPE),
};

export const networkCapturePartialEventSchema = z.union([
  z.strictObject({ ...networkCapturePartialFields, reason: z.literal('chromium-child-target') }),
  z.strictObject({
    ...networkCapturePartialFields,
    reason: z.enum([
      'chromium-target-setup-failed', 'chromium-target-already-running', 'chromium-target-detached-during-setup',
      'chromium-worker-script-outcome-unavailable', 'chromium-request-outcome-unavailable',
    ]),
    targetType: z.string().min(1),
  }),
]);

export type NetworkCapturePartialEvent = z.infer<typeof networkCapturePartialEventSchema>;
