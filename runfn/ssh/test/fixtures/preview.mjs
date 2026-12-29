import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { connect, createServer as createRelay } from "node:net";

const message = new URL("./message.txt", import.meta.url);
const server = createServer(async (_request, response) => {
  try {
    const text = await readFile(message);
    response.writeHead(200, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
    response.end(text);
  } catch {
    response.writeHead(503).end();
  }
});

const endpoint = process.argv[2];
server.listen(Number(process.env.PORT ?? "0"), "127.0.0.1", () => {
  const { port } = server.address();
  if (!endpoint) {
    process.stdout.write(String(port) + "\n");
    return;
  }
  createRelay((client) => {
    const upstream = connect(port, "127.0.0.1");
    client.on("error", () => upstream.destroy());
    upstream.on("error", () => client.destroy());
    client.pipe(upstream).pipe(client);
  }).listen(endpoint);
});
