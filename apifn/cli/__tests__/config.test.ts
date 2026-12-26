import { writeFile } from "node:fs/promises";
import path from "node:path";
import { defineConfig, loadConfig } from "../src/index.js";
import { tempDir } from "./temp-dirs.js";

describe("config loading", () => {
  it("TV-CORE-003: loads default apifn.config.ts", async () => {
    const cwd = await tempDir("apifn-cli-config-");
    await writeFile(
      path.join(cwd, "apifn.config.ts"),
      [
        "export default {",
        "  openapi: { info: { title: 'Test', version: '1.0.0' } },",
        "  router: './src/router.ts',",
        "};",
        "",
      ].join("\n"),
      "utf8"
    );

    const { config, path: loadedPath } = await loadConfig({ cwd });
    expect(loadedPath).toBe(path.join(cwd, "apifn.config.ts"));
    expect(config.openapi?.info?.title).toBe("Test");
    expect(config.router).toBe("./src/router.ts");
  });

  it("TV-CORE-003: config path is overridable", async () => {
    const cwd = await tempDir("apifn-cli-config-");
    const custom = path.join(cwd, "custom.config.ts");

    await writeFile(
      custom,
      [
        "export default { openapi: { info: { title: 'Custom', version: '2.0.0' } } };",
        "",
      ].join("\n"),
      "utf8"
    );

    const { config, path: loadedPath } = await loadConfig({ cwd, configPath: custom });
    expect(loadedPath).toBe(custom);
    expect(config.openapi?.info?.title).toBe("Custom");
  });

  it("NEG-TV-CORE-003: invalid config field type throws clear error", async () => {
    const cwd = await tempDir("apifn-cli-config-");
    await writeFile(
      path.join(cwd, "apifn.config.ts"),
      [
        "export default { openapi: { info: { title: 123 } } };",
        "",
      ].join("\n"),
      "utf8"
    );

    await expect(loadConfig({ cwd })).rejects.toThrow("info.title must be a string");
  });

  it("defineConfig is identity helper", () => {
    const cfg = defineConfig({ output: ".apifn" });
    expect(cfg.output).toBe(".apifn");
  });

  it("accepts an mcp block and rejects unknown or malformed mcp fields", async () => {
    const cwd = await tempDir("apifn-cli-config-");
    const write = (mcp: string) => writeFile(path.join(cwd, "apifn.config.ts"), `export default { mcp: ${mcp} };\n`, "utf8");

    await write(
      "{ spec: './openapi.yml', baseUrl: 'https://api.example.test', include: ['tag:users'], exclude: ['deleteUser'], allowMutations: true, includeDeprecated: false, prefix: 'api_', headers: { Authorization: 'API_TOKEN' }, timeout: 5000, maxResponseBytes: 2048, http: 8080, list: true }"
    );
    const { config } = await loadConfig({ cwd });
    expect(config.mcp).toMatchObject({ headers: { Authorization: "API_TOKEN" }, http: 8080, list: true });
    const schemes = "{ keyAuth: { type: 'apiKey', in: 'header', name: 'X-Api-Key' }, bearer: { type: 'http', scheme: 'bearer', bearerFormat: 'opaque' } }";
    await write(`{ securitySchemes: ${schemes} }`);
    expect((await loadConfig({ cwd })).config.mcp?.securitySchemes?.keyAuth).toEqual({ type: "apiKey", in: "header", name: "X-Api-Key" });
    // A null-prototype record is a plain object too.
    await write("Object.assign(Object.create(null), { headers: Object.assign(Object.create(null), { Authorization: 'API_TOKEN' }) })");
    expect((await loadConfig({ cwd })).config.mcp?.headers).toEqual({ Authorization: "API_TOKEN" });

    const rejected: Array<[string, string]> = [
      ["{ list: 'yes' }", "mcp.list must be a boolean"],
      ["{ listen: true }", "Unknown config field: mcp.listen"],
      // A Map (or Headers) has no own entries to read, so its credentials would vanish silently.
      ["{ headers: new Map([['Authorization', 'API_TOKEN']]) }", "mcp.headers must be an object"],
      ["{ headers: ['API_TOKEN'] }", "mcp.headers must be an object"],
      ["{ headers: { Authorization: 'Bearer x y' } }", "mcp.headers entry 1 must name an environment variable"],
      // Entries Object.entries skips would also vanish: symbol keys, non-enumerable and accessor properties.
      ["{ headers: { [Symbol('Authorization')]: 'API_TOKEN' } }", "mcp.headers must not have symbol keys"],
      [
        "{ headers: Object.defineProperty({}, 'Authorization', { value: 'API_TOKEN', enumerable: false }) }",
        "each mcp.headers entry must be a plain enumerable data property",
      ],
      [
        "{ headers: Object.defineProperty({}, 'Authorization', { get: () => 'API_TOKEN', enumerable: true }) }",
        "each mcp.headers entry must be a plain enumerable data property",
      ],
      ["{ http: 65536 }", "mcp.http must be an integer from 0 to 65535"],
      ["{ http: '8080' }", "mcp.http must be an integer from 0 to 65535"],
      ["{ timeout: 0 }", "mcp.timeout must be an integer"],
      // Node timers fire at once past 2^31-1 ms, so the field names its own limit.
      ["{ timeout: 2147483648 }", "mcp.timeout must be an integer from 1 to 2147483647"],
      ["{ include: 'getUser' }", "mcp.include must be a string[]"],
      ["['spec.yml']", "mcp must be a plain object"],
      // The mcp block is plain data: what validation reads is exactly what reaches the server.
      ["new (class McpOptions { baseUrl = 'https://api.example.test' })()", "mcp must be a plain object"],
      ["Object.assign(Object.create({ exlcude: ['deleteUser'] }), { baseUrl: 'https://api.example.test' })", "mcp must be a plain object"],
      ["Object.defineProperty({}, 'listen', { value: true, enumerable: false })", "mcp.listen must be a plain enumerable data property"],
      ["Object.defineProperty({}, 'exclude', { value: ['deleteUser'], enumerable: false })", "mcp.exclude must be a plain enumerable data property"],
      ["Object.defineProperty({}, 'exclude', { get: () => ['deleteUser'], enumerable: true })", "mcp.exclude must be a plain enumerable data property"],
      ["{ [Symbol('exclude')]: ['deleteUser'] }", "mcp must not have symbol keys"],
      // An Array subclass could serialize as something other than what was checked (toJSON, species).
      ["{ exclude: new (class extends Array { toJSON() { return []; } })('deleteUser') }", "mcp.exclude must be a string[]"],
      ["{ exclude: Object.assign(['deleteUser'], { toJSON: () => [] }) }", "mcp.exclude must be a string[]"],
      ["{ include: [, 'getUser'] }", "mcp.include must be a string[]"],
      ["{ securitySchemes: { keyAuth: { type: 'apiKey', in: 'query', name: 'key' } } }", "mcp.securitySchemes.keyAuth.in is not valid for an apiKey scheme"],
      ["{ securitySchemes: { keyAuth: { type: 'apiKey', in: 'header' } } }", "mcp.securitySchemes.keyAuth.name is required"],
      ["{ securitySchemes: { keyAuth: { type: 'http', scheme: 'bearer', flows: {} } } }", "Unknown config field: mcp.securitySchemes.keyAuth.flows"],
      ["{ securitySchemes: { keyAuth: { type: 'oauth2' } } }", 'mcp.securitySchemes.keyAuth.type must be "apiKey" or "http"'],
      ["{ securitySchemes: new Map() }", "mcp.securitySchemes must be an object"],
      ["{ securitySchemes: JSON.parse('{\"__proto__\": { \"type\": \"http\", \"scheme\": \"bearer\" } }') }", "mcp.securitySchemes.__proto__ is not a supported scheme name"],
    ];
    for (const [mcp, message] of rejected) {
      await write(mcp);
      await expect(loadConfig({ cwd }), mcp).rejects.toThrow(message);
    }
  });
});
