import { z } from 'zod';

// Nested shapes match the Python server's models: both servers read one shared table.
const text = z.string().nullish();
const time = z.number().finite();
const stringRecord = z.record(z.string(), z.string()).nullish();
const record = z.record(z.string(), z.unknown()).nullish();
/** Counts characters, as PostgreSQL and the Python server do, and not UTF-16 units. */
const atMost = (length: number) => (value: string): boolean =>
  value.length <= length || (value.length <= 2 * length && [...value].length <= length);

/**
 * Whether JSON in UTF-8 can hold a value as it is. UTF-8 has no half of a surrogate pair, and
 * JSON no infinity, which is how JSON.parse reads a number that is too large, such as 1e400.
 */
export function isWellFormed(value: unknown): boolean {
  if (typeof value === 'string') return !/\p{Surrogate}/u.test(value);
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value !== 'object' || value === null) return true;
  return Object.entries(value).every(([name, item]) => isWellFormed(name) && isWellFormed(item));
}

/**
 * Fits a 200 character text column. PostgreSQL stores no NUL in text, and UTF-8 turns
 * half of a surrogate pair into U+FFFD, which would be the name of another application.
 */
const fitsColumn = (value = ''): boolean =>
  atMost(200)(value) && !value.includes('\0') && isWellFormed(value);
export const columnText = z.string().refine(fitsColumn);

/** `http:`, `https:` or a relative path, without user information. */
function isAttachmentUrl(url: string): boolean {
  // Browsers trim or drop these characters, which could hide a scheme or an authority.
  // eslint-disable-next-line no-control-regex
  if (!url || url !== url.trim() || /[\u0000-\u001f\u007f]/.test(url)) return false;
  const absolute = /^https?:\/\/([^/\\?#]+)/i.exec(url);
  if (absolute) return !absolute[1].includes('@') && URL.canParse(url);
  return !/^(?:[a-z][a-z0-9+.-]*:|[\\/]{2})/i.test(url);
}

const attachmentSchema = z.object({
  id: z.string(),
  name: z.string(),
  type: z.string(),
  size: z.number().int().nonnegative().nullish(),
  kind: text,
  mimeType: text,
  annotationScene: record,
  url: z.string().refine(isAttachmentUrl).nullish(),
  dataUrl: z.string().regex(/^data:[^,#]*,/i).nullish(),
}).passthrough();

export const reportSchema = z.object({
  id: columnText.refine((id) => id.trim() !== ''),
  timestamp: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  title: z.string().trim().min(1).refine(atMost(2000)),
  description: z.string().refine(atMost(100000)).nullish(),
  severity: z.enum(['critical', 'high', 'medium', 'low']),
  tags: z.array(z.string().min(1).refine(atMost(200))).max(100).nullish(),
  app: z.object({ name: columnText.refine((name) => name !== ''), version: text }).passthrough().optional(),
  sessionId: columnText.optional(),
  replayId: columnText.optional(),
  steps: z.array(z.string()).nullish(),
  environment: text,
  release: text,
  breadcrumbs: z.array(z.object({
    type: z.enum(['navigation', 'console', 'network', 'user', 'custom']),
    timestamp: time,
    message: text,
    data: record,
    category: text,
    level: text,
  }).passthrough()).nullish(),
  consoleLogs: z.array(z.object({
    level: z.string(),
    args: z.array(z.unknown()),
    timestamp: time,
  }).passthrough()).nullish(),
  networkRequests: z.array(z.object({
    url: z.string(),
    method: z.string(),
    status: z.number().int().nullish(),
    statusText: text,
    duration: time.nullish(),
    timestamp: time,
    requestHeaders: stringRecord,
    responseHeaders: stringRecord,
  }).passthrough()).nullish(),
  deviceInfo: z.object({
    userAgent: text,
    platform: text,
    language: text,
    screenResolution: text,
    viewportSize: text,
    timezone: text,
    nodeVersion: text,
    memoryUsage: z.record(z.string(), time).nullish(),
  }).passthrough().nullish(),
  user: z.object({ id: text, email: text, username: text }).passthrough().nullish(),
  attachments: z.array(attachmentSchema).nullish(),
  integration: stringRecord.refine((integration) => fitsColumn(integration?.issueId)),
  metadata: record,
}).passthrough();
