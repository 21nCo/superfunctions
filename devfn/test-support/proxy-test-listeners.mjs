import { connect } from "node:net";

export const loopback = "127.0.0.1";

export async function loopbackOccupied(port, host = loopback) {
  return await new Promise((resolve) => {
    const socket = connect({ port, host });
    const finish = (occupied) => {
      socket.destroy();
      resolve(occupied);
    };
    socket.setTimeout(250, () => finish(true));
    socket.once("connect", () => finish(true));
    socket.once("error", (error) => finish(!["ECONNREFUSED", "EADDRNOTAVAIL", "EAFNOSUPPORT"].includes(error.code)));
  });
}

export async function tryListen(server, port) {
  // On macOS a successful loopback bind can shadow a wildcard listener.
  if (await loopbackOccupied(port)) return false;
  return await new Promise((resolve, reject) => {
    server.once("error", (error) => {
      if (error.code === "EADDRINUSE") resolve(false);
      else reject(error);
    });
    server.listen(port, loopback, () => resolve(true));
  });
}

export async function closeListener(server) {
  await new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
    server.closeAllConnections?.();
  });
}
