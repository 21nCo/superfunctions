import { connect } from "node:net";

export const loopback = "127.0.0.1";

async function loopbackOccupied(port, host) {
  return await new Promise((resolve) => {
    const socket = connect({ port, host });
    const finish = (occupied) => {
      socket.destroy();
      resolve(occupied);
    };
    socket.setTimeout(250, () => finish(true));
    socket.once("connect", () => finish(true));
    socket.once("error", (error) => finish(error.code !== "ECONNREFUSED" && !unsupportedAddress(error)));
  });
}

export const unsupportedAddress = (error) => ["EADDRNOTAVAIL", "EAFNOSUPPORT", "ENETUNREACH", "EPROTONOSUPPORT"].includes(error.code);

export async function tryListen(server, port, host = loopback) {
  // On macOS a successful loopback bind can shadow a wildcard listener.
  if (port !== 0 && process.platform === "darwin" && await loopbackOccupied(port, host)) return false;
  return await new Promise((resolve, reject) => {
    server.once("error", (error) => {
      if (error.code === "EADDRINUSE" || error.code === "EACCES") resolve(false);
      else reject(error);
    });
    server.listen(port, host, () => resolve(true));
  });
}

export async function closeListener(server) {
  await new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
    server.closeAllConnections?.();
  });
}
