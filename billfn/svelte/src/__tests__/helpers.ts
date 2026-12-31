export const meta = { timestamp: '2026-01-01T00:00:00.000Z' };
export const success = <T>(data: T) => ({ ok: true, data, meta });

export function deferred() {
  let resolve!: (reply: unknown) => void;
  const promise = new Promise((settle) => { resolve = settle; });
  return { promise, resolve };
}
