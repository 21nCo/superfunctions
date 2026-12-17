import { z } from 'zod';

// Kept outside server.ts: the tool modules build their schemas at import time,
// and server.ts imports those modules, so a helper defined there is not yet
// initialised when a tool module is evaluated first.
export function strictObjectSchema<TShape extends z.ZodRawShape>(
  shape: TShape,
) {
  return z.strictObject(shape);
}
