import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { TestProject } from 'vitest/node';

declare module 'vitest' {
  interface ProvidedContext { slowBackend: string }
}

/** Runs in Node beside the Workers tests: a backend that answers after a second. */
export default async function setup({ provide }: TestProject) {
  const server = createServer((_request, response) => { setTimeout(() => response.end('late'), 1_000); });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  provide('slowBackend', `http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  return () => { server.closeAllConnections(); server.close(); };
}
