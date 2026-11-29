import { writeSync } from "node:fs";

// Fixture router for `apifn mcp`: two reads, one mutation and one deprecated read.
// Writes at import through the console, process.stdout and file descriptor 1, as a logger would,
// and leaves a timer running that writes to file descriptor 1; stdio mode must keep all of it off
// stdout, and the timer must neither write while the server runs nor keep the server alive.
console.log("fixture router loaded");
console.dir({ fixture: "router dir" });
process.stdout.write("fixture router banner\n");
writeSync(1, "fixture router fd1\n");
let tick = 0;
setInterval(() => {
  tick += 1;
  writeSync(1, `fixture router tick ${tick}\n`);
}, 25);

const user = {
  type: "object",
  properties: { id: { type: "string" }, name: { type: "string" } },
  required: ["id", "name"],
};

export default {
  getRoutes() {
    return [
      {
        method: "GET",
        path: "/users/:id",
        handler: async () => Response.json({ id: "1", name: "Ada" }),
        meta: {
          operationId: "getUser",
          summary: "Get a user",
          responses: { 200: { description: "The user", schema: user } },
        },
      },
      {
        method: "GET",
        path: "/users",
        handler: async () => Response.json([]),
        meta: {
          operationId: "listUsers",
          summary: "List users",
          query: { limit: { type: "integer" } },
          responses: { 200: { description: "All users" } },
        },
      },
      {
        method: "POST",
        path: "/users",
        handler: async () => Response.json({ id: "2", name: "Grace" }),
        meta: {
          operationId: "createUser",
          summary: "Create a user",
          body: { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
          responses: { 201: { description: "Created", schema: user } },
        },
      },
      {
        method: "GET",
        path: "/legacy",
        handler: async () => Response.json({}),
        meta: {
          operationId: "getLegacy",
          summary: "Old endpoint",
          deprecated: true,
          responses: { 200: { description: "Legacy" } },
        },
      },
    ];
  },
};
