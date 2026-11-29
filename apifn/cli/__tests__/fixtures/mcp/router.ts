// Fixture router for `apifn mcp`: two reads, one mutation and one deprecated read.
// Writes to the console at import, which stdio mode must keep off stdout.
console.log("fixture router loaded");
console.dir({ fixture: "router dir" });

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
