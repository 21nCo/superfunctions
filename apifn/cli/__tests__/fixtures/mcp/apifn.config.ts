// Logs at import, before `apifn mcp` reads its own options; stdout must not carry it.
console.log("fixture config loaded");
process.stdout.write("fixture config banner\n");

export default {
  router: "./router.ts",
  openapi: { info: { title: "Fixture API", version: "2.3.4" } },
};
