import http from "node:http";

const loopback = "127.0.0.1";

async function occupy(port) {
  const server = http.createServer((_request, response) => {
    response.writeHead(503, { Connection: "close" });
    response.end("DevFn test: machine proxy port is occupied");
  });
  return await new Promise((resolve, reject) => {
    server.once("error", (error) => {
      if (error.code === "EADDRINUSE") resolve(undefined);
      else reject(error);
    });
    server.listen(port, loopback, () => resolve(server));
  });
}

export async function setup() {
  const ports = process.platform === "darwin" ? [2019, 8080, 8443] : [2019];
  const servers = [];
  const close = async () => {
    await Promise.all(servers.map((server) => new Promise((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
      server.closeAllConnections();
    })));
  };
  try {
    for (const port of ports) {
      const server = await occupy(port);
      if (server) servers.push(server);
    }
  } catch (error) {
    await close();
    throw error;
  }
  return close;
}
