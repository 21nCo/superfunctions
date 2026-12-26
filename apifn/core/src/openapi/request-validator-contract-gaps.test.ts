import { describe, expect, it } from "vitest";
import {
  OpenAPIRequestValidatorContractError,
  createOpenAPIRequestValidator,
  validateAndDereferenceOpenAPI,
  validateOpenAPI,
  type OpenAPIDocument,
  type OpenAPIRequestValidator,
} from "../index.js";

type Json = Record<string, unknown>;

const ok = { responses: { "200": { description: "OK" } } };

/** A contract with one GET route, `/v` unless the parameters need another. */
function contract(parameters: Json[], { path = "/v", components }: { path?: string; components?: Json } = {}): Json {
  return {
    openapi: "3.1.0",
    info: { title: "Contract gaps API", version: "1.0.0" },
    paths: { [path]: { get: { parameters, ...ok } } },
    ...(components ? { components } : {}),
  };
}

const query = (schema: Json): Json => ({ name: "q", in: "query", schema });
const create = (schema: Json, schemas: Json = {}) =>
  createOpenAPIRequestValidator(contract([query(schema)], { components: { schemas } }));
const get = (validator: OpenAPIRequestValidator, url: string) => validator.validate({ method: "GET", url });

async function refusal(creation: Promise<unknown>): Promise<Error> {
  const error = await creation.then(() => null, (reason: unknown) => reason);
  expect(error).toBeInstanceOf(OpenAPIRequestValidatorContractError);
  return error as Error;
}

describe("a limit beside a $ref", () => {
  const N = { type: "integer", minimum: 10 };
  const ref = "#/components/schemas/N";

  it.each<[string, unknown]>([
    ["type", "integer"],
    ["const", 12],
    ["enum", [12]],
    ["minimum", 1],
    ["maximum", 20],
    ["exclusiveMinimum", 1],
    ["exclusiveMaximum", 20],
    ["multipleOf", 2],
    ["minLength", 1],
    ["maxLength", 5],
    ["pattern", "^1"],
    ["format", "int32"],
    ["items", { type: "string" }],
    ["minItems", 1],
    ["maxItems", 5],
    ["uniqueItems", true],
  ])("refuses %s, naming the parameter and the keyword", async (keyword, value) => {
    const { message } = await refusal(create({ $ref: ref, [keyword]: value }, { N }));
    expect(message).toContain("query parameter 'q' of '/v'");
    expect(message).toContain(`'${keyword}' beside a $ref`);
  });

  it("keeps annotations beside a $ref, with the limits of its target", async () => {
    const annotations = {
      title: "Page", description: "A page", default: 10, example: 11, examples: [12], deprecated: true, "x-note": { minimum: 1 },
    };
    const validator = await create({ $ref: ref, ...annotations }, { N });
    expect(get(validator, "/v?q=5")).toMatchObject({ valid: false, code: "invalid_parameters" });
    expect(get(validator, "/v?q=10")).toMatchObject({ valid: true, parameters: { query: { q: 10 } } });
    expect(validator.document.paths?.["/v"]?.get?.parameters?.[0]).toEqual(query({ ...N, ...annotations }));
  });

  it("finds it further along a reference chain, in list items, in a shared parameter and in an external document", async () => {
    const schemas = { N, Loose: { $ref: ref, minimum: 1 }, Named: { $ref: "#/components/schemas/Loose", description: "Loose" } };
    const url = "https://example.invalid/schemas.json";
    const external = JSON.stringify({ N, Loose: { $ref: "#/N", minimum: 1 } });
    for (const schema of [
      { $ref: "#/components/schemas/Loose" },
      { $ref: "#/components/schemas/Named" },
      { type: "array", items: { $ref: ref, minimum: 1 } },
      { $ref: `${url}#/Loose` },
      { $ref: `${url}#/N`, minimum: 1 },
    ]) {
      const parameters = { Shared: query(schema) };
      for (const parameter of [query(schema), { $ref: "#/components/parameters/Shared" }]) {
        const document = contract([parameter], { components: { schemas, parameters } });
        const { message } = await refusal(
          createOpenAPIRequestValidator(document, { externalReferences: new Map([[url, external]]) }),
        );
        expect(message, JSON.stringify(schema)).toMatch(/query parameter 'q' of '\/v'.*'minimum' beside a \$ref/);
      }
    }
  });

  it.each<[string, Json]>([
    ["a plain schema", N],
    ["a schema that holds itself", { ...N, $defs: { self: { $ref: ref } } }],
    ["a schema that holds itself further down", { ...N, contentSchema: { type: "array", items: { $ref: ref } } }],
  ])("finds it whichever parameter refers to %s first", async (_label, target) => {
    const plain = { ...query({ $ref: ref }), name: "plain" };
    for (const limited of [{ $ref: ref, maximum: 20 }, { $ref: ref, minimum: 20 }]) {
      for (const parameters of [[plain, query(limited)], [query(limited), plain], [plain, query({ $ref: "#/components/schemas/Limited" })]]) {
        const document = contract(parameters, { components: { schemas: { N: target, Limited: limited } } });
        const { message } = await refusal(createOpenAPIRequestValidator(document));
        expect(message).toMatch(/query parameter 'q' of '\/v'.*beside a \$ref/);
      }
    }
    const validator = await createOpenAPIRequestValidator(contract([plain], { components: { schemas: { N: target } } }));
    expect(get(validator, "/v?plain=5").valid).toBe(false);
  });

  it.each(["x-apifn-ref-siblings", "x-apifn-ref-siblings-", "x-apifn-ref-siblings0:minimum", "x-apifn-ref-siblings0:"])("finds it behind a reference with an extension named %s", async (name) => {
    const url = "https://example.invalid/schemas.json";
    const Loose = { $ref: "#/N", minimum: 1 };
    const externalReferences = new Map([[url, JSON.stringify({ N, Loose })]]);
    const schemas = { N, Loose: { $ref: ref, minimum: 1 } };
    for (const target of ["#/components/schemas/Loose", `${url}#/Loose`]) {
      const document = contract([query({ $ref: target, [name]: "custom" })], { components: { schemas } });
      const { message } = await refusal(createOpenAPIRequestValidator(document, { externalReferences }));
      expect(message).toContain("'minimum' beside a $ref");
    }
    const kept = await createOpenAPIRequestValidator(
      contract([query({ $ref: ref, [name]: "custom" })], { components: { schemas } }),
    );
    expect(kept.document.paths?.["/v"]?.get?.parameters?.[0]).toEqual(query({ ...N, [name]: "custom" }));
  });

  it("does not make a pointer to a missing field resolve", async () => {
    const schemas = { N, Loose: { $ref: ref, minimum: 1 } };
    for (const name of ["x-apifn-ref-siblings", "x-apifn-ref%2Dsiblings", "x-apifn-ref-siblings-", "x-apifn-ref-siblings0:minimum", "x-apifn-ref-siblings0%3Aminimum"]) {
      const schema = { ...N, contentSchema: { $ref: `#/components/schemas/Loose/${name}` } };
      const { message } = await refusal(createOpenAPIRequestValidator(contract([query(schema)], { components: { schemas } })));
      expect(message).toContain("Invalid OpenAPI document");
    }
  });

  it("does not mind one that no parameter uses, and leaves no trace of the search", async () => {
    const Loose = { $ref: ref, minimum: 1 };
    const document = contract([query({ $ref: ref })], { components: { schemas: { N, Loose } } });
    const validator = await createOpenAPIRequestValidator(document);
    expect(get(validator, "/v?q=5").valid).toBe(false);
    expect(Object.keys(validator.document.components?.schemas?.Loose ?? {}).sort()).toEqual(["minimum", "type"]);
    expect(Object.keys(await validateAndDereferenceOpenAPI(document as unknown as OpenAPIDocument))).toEqual(["document", "errors"]);
    await expect(validateOpenAPI(contract([query(Loose)], { components: { schemas: { N } } }) as unknown as OpenAPIDocument)).resolves.toEqual([]);
  });
});

describe("a field beside the $ref of a parameter, path item or operation", () => {
  const url = "https://example.invalid/parts.json";
  const limited = (minimum: number, more: Json = {}): Json => ({ ...query({ type: "integer", minimum }), required: true, ...more });
  const P = limited(10);
  const loose = { type: "integer", minimum: 1 };
  const item = { get: { parameters: [P], ...ok } };
  /** The parts a reference can name, in the description itself and in an external document. */
  const parts = (parameters: Json, pathItems: Json) => {
    const external = (values: Json) => JSON.parse(JSON.stringify(values).replace(/#\/components\//g, "#/")) as Json;
    return {
      components: { parameters: { P, ...parameters }, pathItems: { I: item, ...pathItems } },
      externalReferences: new Map([[url, JSON.stringify({ parameters: { P, ...external(parameters) }, pathItems: { I: item, ...external(pathItems) } })]]),
    };
  };
  const at = (kind: string, name: string) => [`#/components/${kind}/${name}`, `${url}#/${kind}/${name}`];
  const build = (paths: Json, parameters: Json = {}, pathItems: Json = {}) => {
    const { components, externalReferences } = parts(parameters, pathItems);
    return createOpenAPIRequestValidator({ ...contract([], { components }), paths }, { externalReferences });
  };
  const withParameter = (parameter: Json, parameters: Json = {}) => build({ "/v": { get: { parameters: [parameter], ...ok } } }, parameters);

  it.each<[string, unknown]>([
    ["schema", loose],
    ["required", false],
    ["name", "q"],
    ["name", "other"],
    ["in", "query"],
    ["in", "header"],
    ["style", "form"],
    ["explode", true],
    ["allowReserved", true],
    ["allowEmptyValue", false],
    ["content", { "text/plain": { schema: loose } }],
  ])("refuses the parameter field %s: %j", async (field, value) => {
    // A parameter with both a schema and a content is invalid whatever it refers to.
    const Target = field === "content" ? { name: "q", in: "query", content: { "text/plain": { schema: { type: "integer" } } } } : P;
    for (const $ref of at("parameters", "Target")) {
      const { message } = await refusal(withParameter({ $ref, [field]: value }, { Target }));
      expect(message).toMatch(/parameter '\w+' of '\/v'/);
      expect(message).toContain(`'${field}' beside a $ref`);
    }
  });

  it("refuses one that renames the parameter to a header the validator skips", async () => {
    const { message } = await refusal(withParameter({ $ref: "#/components/parameters/P", name: "Accept", in: "header" }));
    expect(message).toContain("'name', 'in' beside a $ref");
  });

  it("refuses it on a parameter of the path item, also when the operation declares its own", async () => {
    const parameters = [{ $ref: "#/components/parameters/P", required: false }];
    for (const operation of [ok, { parameters: [P], ...ok }]) {
      const { message } = await refusal(build({ "/v": { parameters, get: operation } }));
      expect(message).toContain("'required' beside a $ref");
    }
  });

  it.each<[string, Json]>([
    ["get", { get: { parameters: [limited(1)], ...ok } }],
    ["post", { post: ok }],
    ["parameters", { parameters: [limited(1)] }],
  ])("refuses the path item field %s", async (field, fields) => {
    for (const $ref of at("pathItems", "I")) {
      const { message } = await refusal(build({ "/v": { $ref, ...fields } }));
      expect(message).toBe(`Unsupported path item '/v': '${field}' beside a $ref`);
    }
  });

  it("refuses the parameters of an operation, and a path beside the $ref of the paths", async () => {
    const operation = { $ref: "#/components/pathItems/I/get", parameters: [limited(1)] };
    expect((await refusal(build({ "/v": { get: operation } }))).message).toBe("Unsupported operation GET '/v': 'parameters' beside a $ref");
    const document = { ...contract([]), "x-paths": { "/v": item }, paths: { $ref: "#/x-paths", "/v": { get: ok } } };
    expect((await refusal(createOpenAPIRequestValidator(document))).message).toBe("Unsupported paths: '/v' beside a $ref");
  });

  it("refuses the paths beside the $ref of the document", async () => {
    for (const $ref of ["#/x-base", url]) {
      const document = { ...contract([limited(1)]), "x-base": { paths: { "/v": item } }, $ref };
      const externalReferences = new Map([[url, JSON.stringify({ paths: { "/v": item } })]]);
      expect((await refusal(createOpenAPIRequestValidator(document, { externalReferences }))).message).toBe("Unsupported document: 'paths' beside a $ref");
    }
  });

  it.each(["content", "headers", "links", "properties", "examples", "components", "$defs", "limits"])("finds it in a target stored under %s", async (key) => {
    const N = { type: "integer", minimum: 10 };
    const stored = (value: Json) => ({ components: { parameters: { P }, schemas: { N, Shared: { group: { [key]: value } } } } });
    const $ref = `#/components/schemas/Shared/group/${key}`;
    for (const [parameter, value, field] of [
      [query({ $ref }), { $ref: "#/components/schemas/N", minimum: 1 }, "minimum"],
      [query({ $ref }), { $ref: "#/components/schemas/N", items: loose }, "items"],
      [{ $ref }, { $ref: "#/components/parameters/P", required: false }, "required"],
    ] as Array<[Json, Json, string]>) {
      const { message } = await refusal(createOpenAPIRequestValidator(contract([parameter], stored(value))));
      expect(message).toContain(`'${field}' beside a $ref`);
    }
  });

  it("resolves recursive schemas of an operation as without such a field", async () => {
    const schemas = {
      Tree: { type: "array", items: { $ref: "#/components/schemas/Node" } },
      Node: { type: "object", properties: { children: { $ref: "#/components/schemas/Tree", description: "d" } } },
      Unused: { $ref: "#/components/schemas/Tree", minItems: 1 },
    };
    const content = { "application/json": { schema: { $ref: "#/components/schemas/Tree" } } };
    const document = {
      ...contract([]), paths: { "/v": { get: { parameters: [P], responses: { "200": { description: "OK", content } } } } }, components: { schemas },
    };
    const result = get(await createOpenAPIRequestValidator(document), "/v?q=10");
    if (!result.valid) throw new Error("Expected a valid result");
    const pending: unknown[] = [result.matched.operation];
    const seen = new Set<unknown>();
    while (pending.length) {
      const value = pending.pop();
      if (typeof value !== "object" || value === null || seen.has(value)) continue;
      seen.add(value);
      expect(value).not.toHaveProperty("$ref");
      pending.push(...Object.values(value));
    }
  });

  it("takes a required list beside a $ref for the schema keyword, and a required boolean for the parameter field", async () => {
    const required = ["id"];
    const schemas = {
      A: { type: "array", items: { $ref: "#/components/schemas/C", description: "d" } },
      C: { type: "array", items: { $ref: "#/components/schemas/A", required } },
    };
    const schema = { type: "object", properties: { a: { $ref: "#/components/schemas/A" }, c: { $ref: "#/components/schemas/C", required } } };
    const responses = { "200": { description: "OK", content: { "application/json": { schema } } } };
    const document = (parameter: Json) => ({
      ...contract([], { components: { parameters: { P }, schemas } }), paths: { "/v": { get: { parameters: [parameter], responses } } },
    });
    const validator = await createOpenAPIRequestValidator(document({ $ref: "#/components/parameters/P" }));
    expect(get(validator, "/v").valid).toBe(false);
    expect(get(validator, "/v?q=10").valid).toBe(true);
    const { message } = await refusal(createOpenAPIRequestValidator(document({ $ref: "#/components/parameters/P", required: false })));
    expect(message).toBe("Unsupported query parameter 'q' of '/v': 'required' beside a $ref");
  });

  it("does not take the names in a map for fields", async () => {
    const header = { schema: { type: "string" } };
    const callback = { "/cb": { post: ok } };
    const extra = { "x-headers": { Other: header }, "x-webhooks": { other: { post: ok } }, "x-scopes": { other: "Other" }, components: {
      callbacks: { C: callback },
      securitySchemes: { auth: { type: "oauth2", flows: { clientCredentials: { tokenUrl: "https://e.invalid", scopes: { $ref: "#/x-scopes", name: "Name" } } } } },
    } };
    for (const [operation, webhooks] of [
      [{ responses: { "200": { description: "OK", headers: { $ref: "#/x-headers", name: header, in: header, type: header } } } }, {}],
      [{ ...ok, callbacks: { $ref: "#/components/callbacks", get: callback } }, {}],
      [{ ...ok, callbacks: { c: { $ref: "#/components/callbacks/C", "/other": { post: ok } } } }, {}],
      [{ ...ok, security: [{ auth: ["name"] }] }, {}],
      [ok, { $ref: "#/x-webhooks", get: { post: ok }, "/hook": { post: ok } }],
    ]) {
      const document = { ...contract([]), ...extra, webhooks, paths: { "/v": { get: { parameters: [P], ...operation } } } };
      const validator = await createOpenAPIRequestValidator(document);
      expect(get(validator, "/v?q=5").valid).toBe(false);
      expect(get(validator, "/v?q=10").valid).toBe(true);
      expect(JSON.stringify(validator.document)).not.toContain("x-apifn");
    }
  });

  it("finds it further along a reference chain, also behind a description", async () => {
    const Loose = { $ref: "#/components/parameters/P", schema: loose };
    const LooseItem = { $ref: "#/components/pathItems/I", parameters: [] };
    for (const beside of [{}, { description: "d" }]) {
      const Named = { $ref: "#/components/parameters/Loose", ...beside };
      for (const $ref of [...at("parameters", "Loose"), ...at("parameters", "Named")]) {
        const { message } = await refusal(withParameter({ $ref, ...beside }, { Loose, Named }));
        expect(message, $ref).toContain("query parameter 'q' of '/v': 'schema' beside a $ref");
      }
    }
    const NamedItem = { $ref: "#/components/pathItems/LooseItem", summary: "s" };
    for (const $ref of [...at("pathItems", "LooseItem"), ...at("pathItems", "NamedItem")]) {
      const { message } = await refusal(build({ "/v": { $ref, description: "d" } }, {}, { LooseItem, NamedItem }));
      expect(message, $ref).toContain("path item '/v': 'parameters' beside a $ref");
    }
  });

  it("keeps a description beside a $ref, and the summary of a path item, with the limits of its target", async () => {
    const description = "d";
    const texts = { summary: "s", description };
    const Named = { $ref: "#/components/parameters/P", description };
    const NamedItem = { $ref: "#/components/pathItems/I", ...texts };
    const accepted = [
      ...[...at("parameters", "P"), ...at("parameters", "Named")].map(($ref) => ({ get: { parameters: [{ $ref, description }], ...ok } })),
      ...[...at("pathItems", "I"), ...at("pathItems", "NamedItem")].map(($ref) => ({ $ref, ...texts })),
    ];
    for (const pathItem of accepted) {
      const validator = await build({ "/v": pathItem }, { Named }, { NamedItem });
      expect(get(validator, "/v").valid).toBe(false);
      expect(get(validator, "/v?q=5").valid).toBe(false);
      expect(get(validator, "/v?q=10")).toMatchObject({ valid: true, parameters: { query: { q: 10 } } });
      expect(JSON.stringify(validator.document)).not.toContain("x-apifn");
    }
  });
});

describe("a $ref directly inside a components map", () => {
  const url = "https://example.invalid/shared.json";
  const N = { type: "integer", minimum: 10 };
  const loose = { type: "integer", minimum: 1 };
  const viaP = { $ref: "#/components/parameters/P" };
  const viaN = query({ $ref: "#/components/schemas/N" });
  const shared = { parameters: { P: query(N) }, viaN: { P: viaN }, schemas: { N } };
  const build = (parameter: Json, components: Json, external: Json = shared, more: Json = {}) =>
    createOpenAPIRequestValidator(
      { ...contract([parameter], { components }), "x-shared": shared, ...more },
      { externalReferences: new Map([[url, JSON.stringify(external)]]) },
    );

  it.each<[string, string, Json, Json]>([
    ["parameters, alone", "parameters", viaP, { parameters: { $ref: "#/x-shared/parameters" } }],
    ["parameters, with a name beside it", "parameters", viaP, { parameters: { $ref: "#/x-shared/parameters", P: query(loose) } }],
    ["schemas, with a name beside it", "schemas", viaN, { schemas: { $ref: "#/x-shared/schemas", N: loose } }],
    ["schemas, to an external document", "schemas", viaN, { schemas: { $ref: `${url}#/schemas`, N: loose } }],
    ["schemas, used by a shared parameter", "schemas", { $ref: "#/x-shared/viaN/P" }, { schemas: { $ref: "#/x-shared/schemas", N: loose } }],
  ])("is refused in %s", async (_label, map, parameter, components) => {
    const { message } = await refusal(build(parameter, components));
    expect(message).toBe(`Unsupported components map '${map}': a $ref directly inside`);
  });

  it.each([
    "schemas", "responses", "parameters", "examples", "requestBodies", "headers", "securitySchemes", "links", "callbacks", "pathItems",
  ])("is refused in %s, also when nothing uses the map", async (map) => {
    const { message } = await refusal(build(query(N), { [map]: { $ref: `#/x-shared/${map}` } }));
    expect(message).toContain(`components map '${map}'`);
  });

  it.each<[string, Json]>([
    ["at its root", { components: { parameters: { $ref: "#/shared", P: query(loose) } } }],
    ["behind a $ref of the document", { $ref: "#/base", base: { components: { parameters: { $ref: "#/shared", P: query(loose) } } } }],
    ["behind a $ref of the document to an extension", { $ref: "#/x-base", "x-base": { components: { parameters: { $ref: "#/shared", P: query(loose) } } } }],
  ])("is refused in an external document, %s", async (_label, external) => {
    const parameter = { $ref: `${url}#/components/parameters/P` };
    const { message } = await refusal(build(parameter, {}, { shared: shared.parameters, ...external }));
    expect(message).toBe(`Unsupported components map 'parameters' of '${url}': a $ref directly inside`);
  });

  it("is refused in the components themselves, which could name such a map elsewhere", async () => {
    const bad = { parameters: { $ref: "#/x-shared/parameters", P: query(loose) } };
    expect((await refusal(build(viaP, { $ref: "#/x-bad" }, shared, { "x-bad": bad }))).message).toBe("Unsupported components: a $ref directly inside");
    const external = { components: { $ref: "#/shared", parameters: { P: query(loose) } }, shared };
    const { message } = await refusal(build({ $ref: `${url}#/components/parameters/P` }, {}, external));
    expect(message).toBe(`Unsupported components of '${url}': a $ref directly inside`);
  });

  it.each<[string, Json]>([
    ["with a map beside it", { components: { $ref: "#/good", parameters: { P: query(loose) } } }],
    ["to a map with a $ref", { components: { $ref: "#/bad" } }],
  ])("is refused in components behind a $ref of an external document, %s", async (_label, base) => {
    const external = { $ref: "#/base", base, good: shared, bad: { parameters: { $ref: "#/good/parameters", P: query(loose) } } };
    const { message } = await refusal(build({ $ref: `${url}#/components/parameters/P` }, {}, external));
    expect(message).toBe(`Unsupported components of '${url}': a $ref directly inside`);
  });

  it("is refused in a part of an external document that the document or a parameter refers to", async () => {
    const components = { schemas: { $ref: "#/shared/schemas", N: loose } };
    const part = { paths: { "/v": { get: { parameters: [viaN], ...ok } } }, components };
    const { openapi, info } = contract([]);
    const externalReferences = new Map([[url, JSON.stringify({ default: part, shared })]]);
    const message = `Unsupported components map 'schemas' of '${url}': a $ref directly inside`;
    expect((await refusal(createOpenAPIRequestValidator({ openapi, info, $ref: `${url}#/default` } as Json, { externalReferences }))).message).toBe(message);
    const external = { v1: part, "v\n1": part, alias: { $ref: "#/v1/components" }, shared };
    for (const pointer of ["#/v1/components/schemas/N", "#/alias/schemas/N", "#/v%0A1/components/schemas/N"]) {
      expect((await refusal(build(query({ $ref: url + pointer }), {}, external))).message).toBe(message);
    }
  });

  it("reads the document once, so it cannot differ from what is checked", async () => {
    let reads = 0;
    const document = Object.defineProperty({ ...contract([viaP]), "x-shared": shared }, "components", {
      enumerable: true, get: () => ({ parameters: reads++ ? { $ref: "#/x-shared/parameters", P: query(loose) } : shared.parameters }),
    });
    const validator = await createOpenAPIRequestValidator(document);
    expect(get(validator, "/v?q=5").valid).toBe(false);
  });

  it("is not needed: the same definitions written out are accepted and keep their limits", async () => {
    const components = { parameters: shared.parameters, schemas: shared.schemas };
    for (const parameter of [viaP, viaN, { $ref: "#/x-shared/viaN/P" }, { $ref: `${url}#/components/parameters/P` }]) {
      const validator = await build(parameter, components, { components });
      expect(get(validator, "/v?q=5").valid).toBe(false);
      expect(get(validator, "/v?q=10").valid).toBe(true);
    }
  });

  it("does not mind a $ref of an entry, or a definition or property named components", async () => {
    const toN = { $ref: "#/components/schemas/N" };
    const components = {
      parameters: { P: { $ref: "#/x-shared/parameters/P" } },
      schemas: { N, components: toN, Product: { type: "object", properties: { components: toN } } },
      "x-note": { $ref: "#/nowhere" },
    };
    const definitions = { component: N, components: { type: "array", items: { $ref: "#/component" } } };
    const bundle = { v1: { components: { schemas: { N } } } };
    const rooted = { $ref: "#/$defs/N", $defs: { N, Part: { type: "object", properties: { components: { $ref: "#/$defs/N" } } } } };
    for (const [parameter, external] of [
      [viaP, definitions], [query({ $ref: `${url}#/v1/components/schemas/N` }), bundle], [query({ $ref: url }), rooted],
    ]) {
      const validator = await build(parameter, components, external);
      expect(get(validator, "/v?q=5").valid).toBe(false);
      expect(get(validator, "/v?q=10").valid).toBe(true);
    }
  });
});

describe("a path placeholder without a parameter", () => {
  const id = { name: "id", in: "path", required: true, schema: { type: "string", minLength: 2 } };
  const document = (item: Json, path = "/i/{id}") => ({ ...contract([]), paths: { [path]: item } });

  it.each<[string, Json]>([
    ["no parameter at all", { get: ok }],
    ["a parameter on another method only", { get: ok, post: { parameters: [id], ...ok } }],
    ["a query parameter of the same name", { get: { parameters: [{ ...id, in: "query" }], ...ok } }],
  ])("is refused with %s", async (_label, item) => {
    const { message } = await refusal(createOpenAPIRequestValidator(document(item)));
    expect(message).toContain("'id'");
    expect(message).toContain("GET '/i/{id}'");
  });

  it("is refused for one of several placeholders in a segment", async () => {
    const { message } = await refusal(createOpenAPIRequestValidator(document({ get: { parameters: [id], ...ok } }, "/i/{id}.{ext}")));
    expect(message).toContain("'ext'");
  });

  it("is accepted when the operation or the path item declares it", async () => {
    for (const item of [{ get: { parameters: [id], ...ok } }, { parameters: [id], get: ok }]) {
      const validator = await createOpenAPIRequestValidator(document(item));
      expect(get(validator, "/i/x")).toMatchObject({ valid: false, code: "invalid_parameters" });
      expect(get(validator, "/i/xy")).toMatchObject({ valid: true, parameters: { path: { id: "xy" } } });
    }
  });

  it("still names a declared path parameter that the template lacks", async () => {
    const { message } = await refusal(createOpenAPIRequestValidator(document({ get: { parameters: [{ ...id, name: "userId" }], ...ok } })));
    expect(message).toContain("'userId' does not appear in the path template");
  });
});

/** Contract text whose parameter schema is `schema`, written as given. */
const jsonText = (schema: string, extra = "") =>
  JSON.stringify(contract([query({ slot: 0 })])).replace('{"slot":0}', () => schema).replace(/\}$/, () => `${extra}}`);
const yamlText = (schema: string, extra = "", directive = "") => `${directive}openapi: "3.1.0"
info: { title: Contract gaps API, version: "1.0.0" }
paths:
  /v:
    get:
      parameters:
        - { name: q, in: query, schema: ${schema} }
      responses: { "200": { description: OK } }
${extra}`;
const yaml11 = (schema: string, extra = "") => yamlText(schema, extra, "%YAML 1.1\n---\n");

describe("a length or item limit that is not written as a whole number", () => {
  const schemas: Array<[string, (limit: string) => string]> = [
    ["minLength", (limit) => `{"type":"string","minLength":${limit}}`],
    ["maxLength", (limit) => `{"type":"string","maxLength":${limit}}`],
    ["minItems", (limit) => `{"type":"array","items":{"type":"string"},"minItems":${limit}}`],
    ["maxItems", (limit) => `{"type":"array","items":{"type":"string"},"maxItems":${limit}}`],
  ];

  it.each(schemas)("refuses a rounded %s and accepts a whole one", async (keyword, schema) => {
    for (const written of ["3.00000000000000001", "2.99999999999999999", "1e-400"]) {
      for (const text of [jsonText(schema(written)), yamlText(schema(written))]) {
        const { message } = await refusal(createOpenAPIRequestValidator(text));
        expect(message, written).toContain("query parameter 'q' of '/v'");
        if (written !== "1e-400") expect(message).toContain(`'${keyword}' is written as ${written}`);
      }
    }
    for (const written of ["3", "3.0", "30e-1", "0.3e1"]) {
      const validator = await createOpenAPIRequestValidator(jsonText(schema(written)));
      const [fits, fails] = keyword.startsWith("min") ? [3, 2] : [3, 4];
      const url = (count: number) => (keyword.endsWith("Length") ? `/v?q=${"a".repeat(count)}` : `/v?${"q=a&".repeat(count)}`);
      expect(get(validator, url(fits)).valid, written).toBe(true);
      expect(get(validator, url(fails)).valid, written).toBe(false);
    }
  });
});

it.each([
  '{"type":"string","minItems":1.00000000000000001}',
  '{"type":"array","items":{"type":"string"},"maxLength":1.00000000000000001}',
  '{"type":"array","items":{"type":"integer","maxLength":1.00000000000000001}}',
])("refuses a rounded limit that does not apply to the type: %s", async (schema) => {
  const { message } = await refusal(createOpenAPIRequestValidator(jsonText(schema)));
  expect(message).toContain("is written as 1.00000000000000001, which is not a whole number");
});

it.each(["", " ", "\n  ", "\uFEFF"])("reads the written limits of a contract text that starts with %j", async (start) => {
  for (const text of [jsonText, yamlText]) {
    await refusal(createOpenAPIRequestValidator(start + text('{"type":"string","minLength":1.00000000000000001}')));
    const validator = await createOpenAPIRequestValidator(start + text('{"type":"integer","format":"int64","maximum":9007199254740993}'));
    expect(get(validator, "/v?q=9007199254740993").valid).toBe(true);
    expect(get(validator, "/v?q=9007199254740994").valid).toBe(false);
  }
});

describe("a percent sign in a URI", () => {
  it.each([
    ["https://e.invalid/%zz", false],
    ["https://e.invalid/%", false],
    ["https://e.invalid/%2", false],
    ["https://e.invalid/%2g?a=%20", false],
    ["https://e.invalid/%%20", false],
    ["https://e.invalid/?a=%zz", false],
    ["https://e.invalid/#%zz", false],
    ["https://e.invalid/%20a", true],
    ["https://e.invalid/%C3%a9?a=%2F#%25", true],
  ])("reads %s as valid: %s", async (value, valid) => {
    const validator = await create({ type: "string", format: "uri" });
    expect(validator.validate({ method: "GET", path: "/v", query: { q: value } }).valid).toBe(valid);
  });

  it("is checked in linear time", async () => {
    const validator = await create({ type: "string", format: "uri" });
    const started = performance.now();
    for (const tail of ["%".repeat(200_000), `${"%20".repeat(70_000)}%`, `${"%2".repeat(100_000)}`]) {
      expect(validator.validate({ method: "GET", path: "/v", query: { q: `urn:${tail}` } }).valid).toBe(false);
    }
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});

describe("whole numbers from 2^53", () => {
  it.each<[string, number | null]>([
    ["9007199254740991", 9007199254740991],
    ["9007199254740992", 9007199254740992],
    ["-9007199254740992", -9007199254740992],
    ["18014398509481984", 18014398509481984],
    ["9007199254740992.0", 9007199254740992],
    ["1e22", 1e22],
    ["9007199254740993", null],
    ["-9007199254740993", null],
    ["18014398509481985", null],
    ["9007199254740992.5", null],
    ["1e23", null],
    ["1e400", null],
  ])("reads the integer %s as %s", async (sent, value) => {
    const result = get(await create({ type: "integer" }), `/v?q=${sent}`);
    if (value === null) expect(result).toMatchObject({ valid: false, code: "invalid_parameters", issues: [{ name: "q" }] });
    else expect(result).toMatchObject({ valid: true, parameters: { query: { q: value } } });
  });

  it("still returns an int64 beyond the safe range as a bigint, and still applies limits", async () => {
    const int64 = await create({ type: "integer", format: "int64" });
    expect(get(int64, "/v?q=9007199254740992")).toMatchObject({ valid: true, parameters: { query: { q: 9007199254740992n } } });
    expect(get(int64, "/v?q=9007199254740993")).toMatchObject({ valid: true, parameters: { query: { q: 9007199254740993n } } });
    for (const schema of [{ type: "integer", maximum: 9007199254740991 }, { type: "integer", format: "int32" }]) {
      expect(get(await create(schema), "/v?q=9007199254740992").valid).toBe(false);
    }
  });
});

describe("a YAML 1.1 literal that no parameter uses", () => {
  it.each([
    ["1000", "1_000"],
    ["10", "012"],
    ["-10", "-012"],
    ["5", "0b1_01"],
    ["31", "+0x1_F"],
    ["90", "1:30"],
    ["-3690", "-1:01:30"],
    ["90.5", "1:30.5"],
    ["1000.5", "1_000.5"],
    ["1000", "1_0e2"],
    ["9007199254740992", "9_007_199_254_740_992"],
  ])("leaves maximum: %s in force beside x-other: %s", async (limit, other) => {
    const schema = `{ type: number, maximum: ${limit} }`;
    for (const text of [yaml11(schema, `x-other: ${other}\n`), `${yaml11(schema)}`.replace("paths:", `x-other: ${other}\npaths:`)]) {
      const validator = await createOpenAPIRequestValidator(text);
      expect(get(validator, `/v?q=${limit}`).valid).toBe(true);
      expect(get(validator, `/v?q=${limit.startsWith("-") ? "0" : "9007199254740994"}`).valid).toBe(false);
    }
  });

  it("still refuses the description when the two differ", async () => {
    // 9_007_199_254_740_993 rounds to the limit, so the text does not settle which of the two the parameter states.
    for (const [limit, other] of [["9007199254740992", "9_007_199_254_740_993"], ["9_007_199_254_740_993", "9007199254740992"]]) {
      await refusal(createOpenAPIRequestValidator(yaml11(`{ type: number, maximum: ${limit} }`, `x-other: ${other}\n`)));
    }
  });
});

it("reads a long YAML 1.1 octal literal with redundant leading zeroes", async () => {
  // As written it is 399 characters; without the zeroes it is 012, which is 10.
  const octal = `${"0".repeat(397)}12`;
  for (const other of [octal, `-${octal}`, `0_${octal}`.slice(0, 400), "0".repeat(400)]) {
    const validator = await createOpenAPIRequestValidator(yaml11("{ type: number, maximum: 10 }", `x-other: ${other}\n`));
    expect(get(validator, "/v?q=10").valid).toBe(true);
    expect(get(validator, "/v?q=11").valid).toBe(false);
  }
  // The length limit still applies to the literal as written, and a limit written as an octal is still refused.
  await refusal(createOpenAPIRequestValidator(yaml11("{ type: number, maximum: 10 }", `x-other: ${"0".repeat(399)}12\n`)));
  await refusal(createOpenAPIRequestValidator(yaml11("{ type: number, maximum: 0_12 }")));
});

describe("data that results and creation share", () => {
  it("gives each 405 result its own allowed methods", async () => {
    const validator = await create({ type: "string" });
    for (let round = 0; round < 2; round += 1) {
      const result = validator.validate({ method: "POST", url: "/v" });
      if (result.valid || result.code !== "method_not_allowed") throw new Error(`Expected a 405, got ${JSON.stringify(result)}`);
      expect(result.allowedMethods).toEqual(["GET"]);
      expect(result.issues[0]?.message).toContain("(allowed: GET)");
      (result.allowedMethods as string[]).push("X");
    }
  });

  it.each([["valid", "/v?q=5"], ["invalid", "/v?q=x"]])("gives each %s result its own matched operation", async (_label, url) => {
    const operation = { operationId: "read", parameters: [query({ type: "integer" })], ...ok };
    const validator = await createOpenAPIRequestValidator({ ...contract([]), paths: { "/v": { get: operation } } });
    const read = () => {
      const result = get(validator, url);
      if (!("matched" in result)) throw new Error(`Expected a matched operation, got ${JSON.stringify(result)}`);
      return result.matched;
    };
    for (let round = 0; round < 2; round += 1) {
      const matched = read();
      expect(matched).toEqual({ method: "GET", pathTemplate: "/v", operationId: "read", operation });
      expect(matched.operation).toBe(matched.operation);
      matched.operationId = "changed";
      matched.pathTemplate = "/changed";
      matched.operation.operationId = "changed";
      matched.operation.parameters?.splice(0);
    }
    const frozen = Object.freeze(read());
    expect(frozen.operation).toEqual(operation);
    expect(frozen.operation).toBe(frozen.operation);
    expect(() => Object.assign(frozen, { operation: { responses: {} } })).toThrow(TypeError);
    expect(frozen.operation).toEqual(operation);
    const replaced = read();
    replaced.operation = { responses: {} };
    expect(replaced.operation).toEqual({ responses: {} });
    expect(structuredClone(read())).toEqual({ method: "GET", pathTemplate: "/v", operationId: "read", operation });
    expect(validator.document.paths?.["/v"]?.get).toEqual(operation);
  });

  it("lets a derived object have its own operation", async () => {
    const result = get(await create({ type: "string" }), "/v");
    if (!result.valid) throw new Error("Expected a valid result");
    const { matched } = result;
    const original = matched.operation;
    const replacement = { responses: {} };
    const derived = Object.create(matched) as typeof matched;
    derived.operation = replacement;
    expect(Object.getOwnPropertyDescriptor(derived, "operation")).toEqual({
      value: replacement, writable: true, enumerable: true, configurable: true,
    });
    expect(matched.operation).toBe(original);
    const fixed = Object.create(Object.freeze(matched)) as typeof matched;
    expect(() => Object.assign(fixed, { operation: replacement })).toThrow(TypeError);
    expect(fixed.operation).toBe(original);
  });

  it("reads the external references once, before the caller can change them", async () => {
    const url = "https://example.invalid/limit.json";
    const limited = (maximum: string) => `{"type":"integer","format":"int64","maximum":${maximum}}`;
    const externalReferences = new Map([[url, limited("9007199254740995")]]);
    const creation = createOpenAPIRequestValidator(contract([query({ $ref: url })]), { externalReferences });
    externalReferences.set(url, limited("9007199254740996"));
    const validator = await creation;
    expect(get(validator, "/v?q=9007199254740995").valid).toBe(true);
    expect(get(validator, "/v?q=9007199254740996").valid).toBe(false);
  });
});

describe("a cookie list in the default style", () => {
  it("reads one item per cookie pair, and an ampersand as part of an item", async () => {
    const validator = await createOpenAPIRequestValidator(
      contract([{ name: "id", in: "cookie", schema: { type: "array", items: { type: "string" } } }]),
    );
    const read = (cookie: string) => validator.validate({ method: "GET", url: "/v", headers: { cookie } });
    expect(read("id=3; id=4")).toMatchObject({ valid: true, parameters: { cookie: { id: ["3", "4"] } } });
    expect(read("id=3&id=4")).toMatchObject({ valid: true, parameters: { cookie: { id: ["3&id=4"] } } });
    const joined = await createOpenAPIRequestValidator(
      contract([{ name: "id", in: "cookie", explode: false, schema: { type: "array", items: { type: "string" } } }]),
    );
    expect(joined.validate({ method: "GET", url: "/v", headers: { cookie: "id=3,4" } })).toMatchObject({
      valid: true, parameters: { cookie: { id: ["3", "4"] } },
    });
    expect(joined.validate({ method: "GET", url: "/v", headers: { cookie: "id=3; id=4" } }).valid).toBe(false);
  });
});
