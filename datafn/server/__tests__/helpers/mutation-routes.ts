import type { createDatafnServer } from "../../src/server.js";

type Json = Record<string, any>;

export function mutationRoutes(server: Awaited<ReturnType<typeof createDatafnServer>>, prefix = "") {
  let seq = 0;
  const send = async (route: string, body: unknown): Promise<{ status: number; body: Json }> => {
    const res = await server.router.handle(
      new Request(`http://localhost/datafn/${route}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
    return { status: res.status, body: (await res.json()) as Json };
  };
  const mutation = (fields: Json) => ({ version: 1, clientId: "c", mutationId: `${prefix}m${++seq}`, ...fields });
  const remove = (id: string, resource: string) => send("mutation", mutation({ resource, operation: "delete", id }));
  const transact = (steps: Json[], atomic = true) =>
    send("transact", { atomic, steps: steps.map((step) => ({ mutation: mutation(step) })) });
  const push = (mutations: Json[]) => {
    const clientId = "client:push";
    return send("push", {
      clientId,
      mutations: mutations.map((fields) => ({ version: 1, clientId, mutationId: `${prefix}p${++seq}`, ...fields })),
    });
  };
  return { send, mutation, remove, transact, push };
}
