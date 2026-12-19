import net from "node:net";

const settings = ["DEVFN_PROXY_ADMIN_PORT", "DEVFN_PROXY_HTTP_PORT", "DEVFN_PROXY_HTTPS_PORT"];
const sockets = [];
try {
  // Keep the selections bound until all three are distinct. Fixtures use
  // the same settings for Caddy, its owner record, and CLI subprocesses.
  for (const setting of settings) {
    const server = net.createServer();
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    sockets.push(server);
    process.env[setting] = String(server.address().port);
  }
} finally {
  await Promise.all(sockets.map((server) => new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  })));
}
