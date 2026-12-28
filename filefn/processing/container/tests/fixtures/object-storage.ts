import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface ObjectStorage {
  /** For `FILEFN_R2_ENDPOINT`. */
  endpoint: string;
  close(): Promise<void>;
}

/** An in-process, in-memory object server the R2 adapter can use as its endpoint. It does not check signatures. */
export async function startObjectStorage(): Promise<ObjectStorage> {
  const objects = new Map<string, { bytes: Buffer; contentType: string }>();
  const server = createServer(async (req, res) => {
    const key = new URL(req.url ?? '/', 'http://localhost').pathname;
    if (req.method === 'PUT') {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      objects.set(key, {
        bytes: Buffer.concat(chunks),
        contentType: req.headers['content-type'] ?? 'application/octet-stream',
      });
      res.writeHead(200, { etag: '"test-etag"' }).end();
      return;
    }
    if (req.method === 'DELETE') {
      objects.delete(key);
      res.writeHead(204).end();
      return;
    }
    const object = objects.get(key);
    if (!object) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, {
      'content-type': object.contentType,
      'content-length': object.bytes.length,
      etag: '"test-etag"',
    });
    res.end(req.method === 'HEAD' ? undefined : object.bytes);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    async close() {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
