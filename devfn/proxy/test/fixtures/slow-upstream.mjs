// A dev server under cold-start load: a small listen backlog and handlers
// that block its event loop, so a burst of new connections overflows the
// listen queue the way Vite's module burst does. It runs in its own process
// because the blocking work would otherwise stall the test's client too.
import http from "node:http";

const [backlog, workMs] = process.argv.slice(2).map(Number);
const server = http.createServer((request, response) => {
  const end = Date.now() + workMs;
  while (Date.now() < end) { /* simulated synchronous transform */ }
  response.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
  response.end(request.url);
});
server.listen({ port: 0, host: "127.0.0.1", backlog }, () => {
  const address = server.address();
  process.stdout.write(`${typeof address === "object" && address ? address.port : 0}\n`);
});
process.on("SIGTERM", () => server.close(() => process.exit(0)));
