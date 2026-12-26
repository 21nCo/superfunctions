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

  it("is refused in an external document", async () => {
    const external = { shared: shared.parameters, components: { parameters: { $ref: "#/shared", P: query(loose) } } };
    const { message } = await refusal(build({ $ref: `${url}#/components/parameters/P` }, {}, external));
    expect(message).toBe(`Unsupported components map 'parameters' of '${url}': a $ref directly inside`);
  });

  it("is refused in the components themselves, which could name such a map elsewhere", async () => {
    const bad = { parameters: { $ref: "#/x-shared/parameters", P: query(loose) } };
    expect((await refusal(build(viaP, { $ref: "#/x-bad" }, shared, { "x-bad": bad }))).message).toBe("Unsupported components: a $ref directly inside");
    const external = { components: { $ref: "#/shared", parameters: { P: query(loose) } }, shared };
    const { message } = await refusal(build({ $ref: `${url}#/components/parameters/P` }, {}, external));
    expect(message).toBe(`Unsupported components of '${url}': a $ref directly inside`);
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

  it("does not mind a $ref of an entry, or a definition, property or annotation named components", async () => {
    const toN = { $ref: "#/components/schemas/N" };
    const components = {
      parameters: { P: { $ref: "#/x-shared/parameters/P" } },
      schemas: { N, components: toN, Product: { type: "object", properties: { components: toN } }, Note: { type: "string", components: { schemas: toN } } },
      "x-note": { $ref: "#/nowhere" },
    };
    const external = { component: N, components: { type: "array", items: { $ref: "#/component" } } };
    const validator = await build(viaP, components, external);
    expect(get(validator, "/v?q=5").valid).toBe(false);
    expect(get(validator, "/v?q=10").valid).toBe(true);
  });

  it("is refused behind a $ref of an external document, and inside an extension", async () => {
    const bad = { parameters: { $ref: "#/x-shared/parameters", P: query(loose) } };
    const behind = { $ref: "#/definitions", definitions: { components: bad }, "x-shared": shared };
    expect((await refusal(build({ $ref: `${url}#/components/parameters/P` }, {}, behind))).message)
      .toBe(`Unsupported '#' of '${url}': a $ref directly inside`);
    expect((await refusal(build({ $ref: "#/x-part/components/parameters/P" }, {}, shared, { "x-part": { components: bad } }))).message)
      .toBe("Unsupported '#/x-part/components/parameters': a $ref directly inside");
  });

  it.each(["definitions", "properties"])("is refused in the components of a part stored under %s", async (key) => {
    const bad = { parameters: { $ref: "#/good/parameters", P: query(loose) } };
    const part = { components: { $ref: "#/bad" } };
    for (const root of [{ $ref: `#/${key}` }, { $ref: "#/hop", hop: { $ref: `#/${key}` } }]) {
      const external = { ...root, [key]: part, good: shared, bad };
      const { message } = await refusal(build({ $ref: `${url}#/components/parameters/P` }, {}, external));
      expect(message).toBe(`Unsupported '#' of '${url}': a $ref directly inside`);
    }
  });

  it("does not mind components of an external file that is not an OpenAPI document", async () => {
    const schemaFile = { type: "integer", components: { schemas: { $ref: "#/$defs/N" } }, $defs: { N } };
    const content = { "application/json": { schema: { $ref: url } } };
    const paths = { "/v": { get: { parameters: [query(N)], responses: { "200": { description: "OK", content } } } } };
    for (const creation of [
      build(viaP, {}, schemaFile, { paths }),
      build(query({ $ref: `${url}#/components` }), {}, { component: N, components: { $ref: "#/component" } }),
    ]) {
      const validator = await creation;
      expect(get(validator, "/v?q=5").valid).toBe(false);
      expect(get(validator, "/v?q=10").valid).toBe(true);
    }
  });
});

describe("a definition found under a name beside a $ref", () => {
  const N = { type: "integer", minimum: 10 };
  const loose = { type: "integer", minimum: 1 };
  const base = { required: true, P: query(N), N, limits: { min: 10, types: ["integer"] }, list: [query(N)], item: { get: { parameters: [query(N)], ...ok } } };
  const build = (item: Json, names: Json) => createOpenAPIRequestValidator({
    ...contract([]), paths: { "/v": item }, "x-base": base, "x-map": { $ref: "#/x-base", ...names }, "x-hop": { deep: { $ref: "#/x-map" } },
  });
  const operation = (parameters: unknown) => ({ get: { parameters, ...ok } });

  it.each<[string, Json, Json]>([
    ["a parameter", operation([{ $ref: "#/x-map/P" }]), { P: query(loose) }],
    ["a parameter, behind another map", operation([{ $ref: "#/x-hop/deep/P" }]), { P: query(loose) }],
    ["the parameters", operation({ $ref: "#/x-map/list" }), { list: [query(loose)] }],
    ["a parameter in a list", operation([{ $ref: "#/x-map/list/0" }]), { list: [query(loose)] }],
    ["a path item", { $ref: "#/x-map/item" }, { item: operation([query(loose)]) }],
    ["an operation", { get: { $ref: "#/x-map/item/get" } }, { item: operation([query(loose)]) }],
    ["a schema", operation([query({ $ref: "#/x-map/N" })]), { N: loose }],
    ["the items of a list", operation([query({ type: "array", items: { $ref: "#/x-map/N" } })]), { N: loose }],
    ["a limit", operation([query({ type: "integer", minimum: { $ref: "#/x-map/limits/min" } })]), { limits: { min: 1 } }],
    ["one of the types", operation([query({ type: [{ $ref: "#/x-map/limits/types/0" }], minimum: 10 })]), { limits: { types: ["string"] } }],
    ["a parameter field", operation([{ ...query(N), required: { $ref: "#/x-map/required" } }]), { required: false }],
  ])("is refused as %s", async (_label, item, names) => {
    expect((await refusal(build(item, names))).message).toBe("Unsupported '#/x-map': a $ref directly inside");
  });

  it("is refused also where the name replaces nothing, and does not matter where a parameter takes another name", async () => {
    expect((await refusal(build(operation([{ $ref: "#/x-map/Q" }]), { Q: query(N) }))).message).toBe("Unsupported '#/x-map': a $ref directly inside");
    const validator = await build(operation([{ $ref: "#/x-map/P" }]), { Q: query(loose) });
    expect(get(validator, "/v?q=5").valid).toBe(false);
    expect(get(validator, "/v?q=10").valid).toBe(true);
  });

  it.each<[string, string, Json]>([
    ["a name with a slash", "#/x-map/a/b", { "x-base": { a: { b: N } }, "x-map": { $ref: "#/x-base", "a/b": loose } }],
    ["a target whose path has a slash", "#/x-map/P/schema", { "x-a/b": { P: { schema: N } }, "x-a/b/P": {}, "x-map": { $ref: "#/x-a/b", P: { schema: loose } } }],
    ["a target that took such a name itself", "#/x-b/schema", { "x-base": { p: { schema: N } }, "x-a": { $ref: "#/x-base", p: {} }, "x-b": { $ref: "#/x-a/p", schema: loose } }],
    ["example data", "#/components/examples/E/value/schema", { "x-base": { schema: N }, components: { examples: { E: { value: { $ref: "#/x-base", schema: loose } } } } }],
    ["default data", "#/components/schemas/T/default/schema", { "x-base": { schema: N }, components: { schemas: { T: { default: { $ref: "#/x-base", schema: loose } } } } }],
    ["an extension of a response named default", "#/components/responses/default/x-map/N", {
      "x-base": { N }, components: { responses: { default: { description: "OK", "x-map": { $ref: "#/x-base", N: loose } } } },
    }],
  ])("is refused through %s", async (_label, $ref, parts) => {
    expect((await refusal(createOpenAPIRequestValidator({ ...contract([query({ $ref })]), ...parts }))).message).toMatch(/: a \$ref directly inside$/);
  });
});

describe("a part that a schema or map states beside its $ref", () => {
  const N = { type: "integer", minimum: 10 };
  const loose = { type: "integer", minimum: 1 };
  const url = "https://example.invalid/parts.json";
  const to = (name: string) => ({ $ref: `#/components/schemas/${name}` });
  const withExternal = (parameter: Json, external: Json) =>
    createOpenAPIRequestValidator(contract([parameter]), { externalReferences: new Map([[url, JSON.stringify(external)]]) });

  // The parser can return the part of the target instead, depending on the order of the document.
  it.each(["properties/a", "$defs/a", "items", "propertyNames", "not"])("is refused as the schema of a parameter: %s", async (part) => {
    const [keyword, name] = part.split("/") as [string, string?];
    const stated = (schema: Json) => ({ [keyword]: name ? { [name]: schema } : schema });
    for (const [target, own] of [[loose, N], [N, loose]] as Array<[Json, Json]>) {
      const { message } = await refusal(create(to(`Dog/${part}`), { Pet: stated(target), Dog: { ...to("Pet"), ...stated(own) } }));
      expect(message).toBe("Unsupported '#/components/schemas/Dog': a $ref directly inside");
      expect((await refusal(withExternal(query({ $ref: `${url}#/map/${part}` }), { base: stated(target), map: { $ref: "#/base", ...stated(own) } }))).message)
        .toBe(`Unsupported '#/map' of '${url}': a $ref directly inside`);
    }
    const validator = await create(to(`Dog/${part}`), { Pet: stated(loose), Dog: stated(N) });
    expect(get(validator, "/v?q=5").valid).toBe(false);
  });

  it("is refused as a parameter", async () => {
    const external = { m: { $ref: "#/n", items: query(loose) }, n: { items: query(N) } };
    expect((await refusal(withExternal({ $ref: `${url}#/m/items` }, external))).message).toBe(`Unsupported '#/m' of '${url}': a $ref directly inside`);
  });

  it("is refused in a file whose root refers to its own definitions, which can give each its own place instead", async () => {
    for (const $ref of [url, `${url}#/definitions/N`]) {
      const { message } = await refusal(withExternal(query({ $ref }), { $ref: "#/definitions/N", definitions: { N } }));
      expect(message).toBe(`Unsupported '#' of '${url}': a $ref directly inside`);
    }
    expect(get(await withExternal(query({ $ref: `${url}#/definitions/N` }), { definitions: { N } }), "/v?q=5").valid).toBe(false);
  });

  it("does not matter in the items of a single value", async () => {
    const maps = { "x-base": { N }, "x-map": { $ref: "#/x-base", N: loose } };
    const validator = await createOpenAPIRequestValidator({ ...contract([query({ ...N, items: { $ref: "#/x-map/N" } })]), ...maps });
    expect(get(validator, "/v?q=5").valid).toBe(false);
  });

  it("is not needed for a refusal in the components of an external document that a parameter uses", async () => {
    for (const [components, name] of [[{ schemas: { $ref: "#/base/schemas" } }, "components map 'schemas'"], [{ $ref: "#/base" }, "components"]] as Array<[Json, string]>) {
      const { message } = await refusal(withExternal(query({ $ref: `${url}#/components/schemas/N` }), { components, base: { schemas: { N } } }));
      expect(message).toBe(`Unsupported ${name} of '${url}': a $ref directly inside`);
    }
  });
});

describe("a $ref that does not lead to an object", () => {
  const url = "https://example.invalid/s.json";
  const int10 = { type: "integer", minimum: 10 };
  const refused = (place: string) => `Unsupported '${place}': its $ref does not lead to an object`;
  const at = (field: string) => refused(`#/paths/~1v/get/parameters/0/${field}`);
  const build = (parameters: unknown, parts: Json = {}, external: Json = {}) => createOpenAPIRequestValidator(
    { ...contract([]), paths: { "/v": { get: { parameters, ...ok } } }, ...parts },
    { externalReferences: new Map([[url, JSON.stringify(external)]]) },
  );
  const limited = (minimum: unknown) => [query({ type: "integer", minimum })];
  const to = ($ref: string) => ({ $ref });
  const Base = { title: "q" };
  const character = { "x-t": "r", components: { schemas: { Base, X: { ...to("#/components/schemas/Base"), title: to("#/x-t/0") } } } };

  it.each<[string, string, unknown, Json, Json?]>([
    ["a character of a string, as the name of a parameter", "name", [{ ...query(int10), name: to("#/components/schemas/X/title/0") }], character],
    ["a character of a string behind another $ref", "name", [{ ...query(int10), name: to("#/components/schemas/X/title/0") }],
      { components: { schemas: { Base, X: to("#/components/schemas/Base") } } }],
    ["the length of a character", "schema/minimum", limited(to("#/components/schemas/C/title/length")),
      { "x-t": "a123456789", components: { schemas: { C: { title: to("#/x-t/0") } } } }],
    ["a built-in of a list", "schema/minimum", limited(to("#/x-l/constructor/length")), { "x-l": [1] }],
    ["the length of a list", "schema/minimum", limited(to("#/x-l/length")), { "x-l": [1] }],
    ["the list of types that holds it", "schema/type/0", [query({ type: [to("#/paths/~1v/get/parameters/0/schema/type")] })], {}],
    ["a number", "schema/minimum", limited(to("#/x-n")), { "x-n": 10 }],
    ["a number, as the items of a list", "schema/items", [query({ type: "array", items: to("#/x-n") })], { "x-n": 10 }],
    ["a built-in of an extension with a $ref of its own", "schema/minimum", limited(to("#/x-a/constructor/length")), { "x-a": to("https://example.invalid/unknown.json") }],
    ["a boolean of an external document", "required", [{ ...query(int10), required: to(`${url}#/no`) }], {}, { no: false }],
  ])("is refused when it leads to %s", async (_label, field, parameters, parts, external) => {
    expect((await refusal(build(parameters, parts, external))).message).toBe(at(field));
  });

  it("is refused when it leads to the text of another $ref", async () => {
    const pattern = to(`${url}#/x-m/$ref`);
    const { message } = await refusal(build([query({ type: "string", pattern })], {}, { "x-m": to("5") }));
    expect(message).toBe(`Unsupported '#/x-m' of '${url}': a $ref directly inside`);
  });

  it("is refused further along a chain, naming the last $ref", async () => {
    const parts = { "x-n": 10, "x-o": { to: to("#/x-n") } };
    expect((await refusal(build(limited(to("#/x-o/to")), parts))).message).toBe(refused("#/x-o/to"));
  });

  it("is refused when it leads to a list of parameters, also on the way of a pointer", async () => {
    const parts = { "x-l": [query(int10)], "x-a": to("#/x-l") };
    expect((await refusal(build(to("#/x-l"), parts))).message).toBe(refused("#/paths/~1v/get/parameters"));
    expect((await refusal(build([to("#/x-a/0")], parts))).message).toBe(refused("#/x-a"));
  });

  it.each<[string, Json, Json, Json]>([
    ["a schema", query(to("#/x-m/a%2Fb/N")), { "x-m": { "a/b": to(url), a: { b: { N: int10 } } } }, {}],
    ["a parameter", to("#/x-m/a%2Fb/P"), { "x-m": { "a/b": to(url), a: { b: { P: query(int10) } } } }, {}],
    ["a schema of an external document", query(to(`${url}#/x-m/a%2Fb/N`)), {}, { "x-m": { "a/b": to("#"), a: { b: { N: int10 } } } }],
  ])("leads to what the parser took where a pointer has two readings, for %s", async (_label, parameter, parts, external) => {
    const other = { N: { type: "integer", minimum: 1 }, P: query({ type: "integer", minimum: 1 }) };
    const validator = await build([parameter], parts, { ...other, ...external });
    expect(["/v?q=5", "/v?q=10"].map((path) => get(validator, path).valid)).toEqual([false, true]);
    expect(validator.document.paths?.["/v"]?.get?.parameters).toEqual([query(int10)]);
  });

  it("is refused as a name that the parser took from a string, whatever another reading of the pointer finds", async () => {
    const X = { ...to("#/components/schemas/Base"), "default/k": "r" };
    for (const schemas of [{ Base: { "default/k": "q", default: to(url) }, X }, { X, Base: { "default/k": "q", default: to(url) } }]) {
      const parameters = [{ ...query(int10), name: to("#/components/schemas/X/default%2Fk/0") }];
      const { message } = await refusal(build(parameters, { components: { schemas } }, { k: { "0": { a: 1 } } }));
      expect(message).toBe(refused("#/paths/~1v/get/parameters/0/name"));
    }
  });

  describe("behind an external $ref that has an extension's name in one place and a schema's in another", () => {
    const S = { $ref: "#/B", "a/b": "r" };
    const B = { N: int10, "a/b": "q", a: { b: { "0": { z: 1 } } } };
    const external = { get: ok, list: { get: { parameters: [query(int10)], ...ok } }, title: "r", Limit: int10, S, B };
    const externalReferences = new Map([[url, JSON.stringify(external)]]);
    const schemas = {
      Carrier: { paths: to("#/components/schemas/Container/$defs") }, Container: { $defs: { "x-link": to(url) } }, V: to("#/components/schemas/Carrier/paths/x-link/S"),
    };
    const through = (name: string) => to(`#/components/schemas/Carrier/paths/x-link/${name}`);
    const make = (paths: Json) => createOpenAPIRequestValidator({ ...contract([], { components: { schemas } }), paths }, { externalReferences });
    const operation = (parameter: Json) => ({ get: { parameters: [parameter], ...ok } });

    it.each<[string, string, Json]>([
      ["an operation", "get", { parameters: [query(int10)], get: through("get") }],
      ["a path item", "", through("list")],
      ["a schema", "get/parameters/0/schema", operation(query(through("Limit")))],
      ["a name", "get/parameters/0/name", operation({ ...query(int10), name: through("title") })],
    ])("is refused for %s, also where it leads to an object", async (_label, place, item) => {
      expect((await refusal(make({ "/v": item }))).message).toBe(refused(`#/paths/~1v${place && `/${place}`}`));
    });

    it("is refused for a name read from a string, whatever other paths use and in either order", async () => {
      const a = { "/a": operation({ ...query(to("#/components/schemas/V/N")), name: "p" }) };
      const v = { "/v": operation({ ...query(int10), name: to("#/components/schemas/V/a%2Fb/0") }) };
      for (const [paths, place] of [[v, "~1v/get/parameters/0/name"], [{ ...v, ...a }, "~1v/get/parameters/0/name"], [{ ...a, ...v }, "~1a/get/parameters/0/schema"]] as const) {
        expect((await refusal(make(paths))).message).toBe(refused(`#/paths/${place}`));
      }
    });

    it("is accepted where the operation refers to the external file directly", async () => {
      const validator = await make({ "/v": { parameters: [query(int10)], get: to(`${url}#/get`) } });
      expect(["/v?q=5", "/v?q=10"].map((path) => get(validator, path).valid)).toEqual([false, true]);
    });
  });

  it.each<[string, string, Json, Json]>([
    ["a schema in example data, behind two more", "#/components/examples/E/value/n", {
      components: { schemas: { C: { type: "object", properties: to("#/x-s") } }, examples: { E: { value: to("#/components/schemas/C/properties") } } },
      "x-s": { n: to(`${url}#/b`), default: int10 },
    }, { b: int10 }],
    ["external component schemas that are one schema", `${url}#/components/schemas`, {}, { components: { schemas: to("#/N") }, N: int10 }],
  ])("is no reason to refuse %s: every $ref leads to an object", async (_label, $ref, parts, external) => {
    const validator = await build([query({ $ref })], parts, external);
    expect(["/v?q=5", "/v?q=10"].map((path) => get(validator, path).valid)).toEqual([false, true]);
  });
});

it("refuses a limit that a reference takes from a string", async () => {
  for (const [keyword, limit] of [["minimum", "#/x-text/length"], ["pattern", "#/x-text/0"]] as const) {
    const schema = { type: keyword === "minimum" ? "integer" : "string", [keyword]: { $ref: limit } };
    const { message } = await refusal(createOpenAPIRequestValidator({ ...contract([query(schema)]), "x-text": "a123456789" }));
    expect(message).toBe(`Unsupported '#/paths/~1v/get/parameters/0/schema/${keyword}': its $ref does not lead to an object`);
  }
});

it("refuses a replaced name before it skips a header or merges parameters", async () => {
  const url = "https://example.invalid/names.json";
  const external = { components: { $ref: "#/base", header: "Accept", query: "q" }, base: { header: "X-Limit", query: "limit" } };
  const externalReferences = new Map([[url, JSON.stringify(external)]]);
  const named = (key: string, where: string) => ({ name: { $ref: `${url}#/components/${key}` }, in: where, required: true, schema: { type: "integer", minimum: 10 } });
  for (const item of [{ get: { parameters: [named("header", "header")], ...ok } }, { parameters: [named("query", "query")], get: { parameters: [query({ type: "integer" })], ...ok } }]) {
    const { message } = await refusal(createOpenAPIRequestValidator({ ...contract([]), paths: { "/v": item } }, { externalReferences }));
    expect(message).toBe(`Unsupported components of '${url}': a $ref directly inside`);
  }
});

it("prepares an object that is both an operation and a schema once for each", async () => {
  const P = query({ type: "integer", minimum: 10 });
  const shared = { parameters: [{ $ref: "#/components/parameters/P", summary: "s" }], ...ok };
  const Note = { type: "object", title: { $ref: "#/components/schemas/Holder/parameters/0/summary" } };
  const components = { parameters: { P }, schemas: { Holder: shared, Note } };
  const { openapi, info } = contract([]);
  const paths = { "/v": { get: shared } };
  for (const document of [{ openapi, info, paths, components }, { openapi, info, components, paths }]) {
    expect(get(await createOpenAPIRequestValidator(document), "/v?q=5").valid).toBe(false);
  }
});

it("keeps the limits of the target when a __proto__ stands beside its $ref", async () => {
  const N = { type: "integer", minimum: 10 };
  const P: Json = { ...query(N), required: true };
  const components = {
    parameters: { P }, schemas: { N, Names: { type: "object", properties: { $ref: "#/x-names", ["__proto__"]: { a: { type: "integer" } } } } },
    pathItems: { I: { get: { parameters: [P], ...ok } } },
  };
  for (const item of [
    { $ref: "#/components/pathItems/I", ["__proto__"]: { parameters: [], get: ok } },
    { get: { $ref: "#/components/pathItems/I/get", ["__proto__"]: { parameters: [] } } },
    { get: { parameters: [{ $ref: "#/components/parameters/P", ["__proto__"]: { required: false } }], ...ok } },
    { get: { parameters: [{ ...P, schema: { $ref: "#/components/schemas/N", ["__proto__"]: { minimum: 1 } } }], ...ok } },
    { get: { parameters: [{ ...P, schema: { $ref: "#/components/schemas/Names/properties/a" } }], ...ok } },
  ]) {
    const document = { ...contract([], { components }), paths: { "/v": item }, "x-names": { a: N } };
    for (const input of [document, JSON.stringify(document)]) {
      const validator = await createOpenAPIRequestValidator(input);
      expect(["/v", "/v?q=5", "/v?q=10"].map((url) => get(validator, url).valid)).toEqual([false, false, true]);
    }
  }
});

it.each([{ enum: [{ $ref: "https://example.invalid/unknown.json" }] }, { const: { $ref: "#nowhere" } }])("reads %j as data, not as a reference", async (schema) => {
  expect((await refusal(create(schema))).message).toContain("const and enum values must be scalars");
});

describe("a recursive schema with a field beside a $ref", () => {
  const to = (name: string, beside: Json = {}) => ({ $ref: `#/components/schemas/${name}`, ...beside });
  const responding = (schema: Json, schemas: Json, parameters: Json[] = []) => ({
    ...contract([], { components: { schemas } }),
    paths: { "/v": { get: { parameters, responses: { "200": { description: "OK", content: { "application/json": { schema } } } } } } },
  });
  const besides: Json[] = [{ description: "d" }, { required: ["id"] }, { minItems: 1 }, { format: "x" }, { name: "x" }, { content: {} }, { title: "x" }];

  it.each(besides)("is accepted in a response with %j, and refused by name in a parameter", async (beside) => {
    const schemas = { A: { type: "array", items: to("C", { description: "d" }) }, C: { type: "array", items: to("A", beside) }, N: { type: "array", items: { type: "string" } } };
    const schema = { type: "object", properties: { a: to("A"), b: to("C", beside) } };
    await expect(createOpenAPIRequestValidator(responding(schema, schemas))).resolves.toBeDefined();
    const { message } = await refusal(createOpenAPIRequestValidator(responding(schema, schemas, [query(to("N", { minItems: 1 }))])));
    expect(message).toBe("Unsupported schema for query parameter 'q' of '/v': 'minItems' beside a $ref");
  });

  it.each(besides)("keeps the descriptions of a response beside an unused schema with %j", async (beside) => {
    const kept = { description: "kept" };
    for (const A of [{ type: "object", properties: { c: to("C", kept) } }, to("C", kept)]) {
      const schemas = { A, C: { type: "object", properties: { a: to("A") } }, L: { type: "array", items: to("C") }, U: to("A", beside) };
      const document = responding(to("A"), schemas);
      const result = get(await createOpenAPIRequestValidator(document), "/v");
      if (!result.valid) throw new Error("Expected a valid result");
      const plain = await validateAndDereferenceOpenAPI(document as unknown as OpenAPIDocument);
      expect(result.matched.operation).toEqual(plain.document?.paths?.["/v"]?.get);
      expect(JSON.stringify(result.matched.operation, seenOnce())).toContain('"kept"');
    }
  });
});

/** A JSON replacer that leaves out an object it has already written, so a circular value can be printed. */
function seenOnce() {
  const seen = new Set<unknown>();
  return (_key: string, value: unknown) => {
    if (typeof value !== "object" || value === null) return value;
    if (seen.has(value)) return undefined;
    seen.add(value);
    return value;
  };
}

it("accepts a summary beside the $ref of a parameter, which has no effect on it", async () => {
  const url = "https://example.invalid/parts.json";
  const P = query({ type: "integer", minimum: 10 });
  const Named = { $ref: "#/components/parameters/P", summary: "s" };
  const externalReferences = new Map([[url, JSON.stringify({ P, Named: { $ref: "#/P", summary: "s" } })]]);
  for (const $ref of ["#/components/parameters/P", "#/components/parameters/Named", `${url}#/P`, `${url}#/Named`]) {
    const document = contract([{ $ref, summary: "s", description: "d" }], { components: { parameters: { P, Named } } });
    const validator = await createOpenAPIRequestValidator(document, { externalReferences });
    expect(validator.document.paths?.["/v"]?.get?.parameters).toEqual([{ ...P, description: "d" }]);
    expect(get(validator, "/v?q=5").valid).toBe(false);
    expect(get(validator, "/v?q=10").valid).toBe(true);
    await expect(validateOpenAPI(document as unknown as OpenAPIDocument, { externalReferences })).resolves.toEqual([]);
  }
  const N = { type: "integer" };
  const Custom = { type: "object", parameters: [{ $ref: "#/components/schemas/N", summary: "s" }] };
  const custom = { title: { $ref: "#/components/schemas/Custom/parameters/0/summary" } };
  expect((await create({ ...N, ...custom }, { N, Custom })).document.paths?.["/v"]?.get?.parameters).toEqual([query({ ...N, title: "s" })]);
  // The same object as a parameter and in a custom keyword of a schema, there also of a header.
  const shared = { $ref: "#/components/parameters/P", summary: "s" };
  for (const parameters of [[shared], [shared, { ...query(N), name: "other" }]]) {
    const holder = { type: "object", parameters };
    const headers = { H: { schema: holder } };
    const schema = { ...N, contentSchema: { title: { $ref: "#/components/schemas/Holder/parameters/0/summary" } } };
    const components = { parameters: { P }, schemas: { Holder: holder }, headers };
    const used = contract([...parameters, { name: "h", in: "header", schema }], { components });
    for (const document of [used, { openapi: used.openapi, info: used.info, components, paths: used.paths }]) {
      const validator = await createOpenAPIRequestValidator(document);
      expect(get(validator, "/v?q=5").valid).toBe(false);
      expect(JSON.stringify(validator.document.components?.headers)).toContain('"summary":"s"');
    }
  }
  await refusal(createOpenAPIRequestValidator(contract([{ ...P, summary: "s" }])));
  await refusal(createOpenAPIRequestValidator(contract([{ $ref: "#/components/parameters/P", summary: 1 }], { components: { parameters: { P } } })));
});

it("refuses a required list with a $ref of its own beside the $ref of a parameter", async () => {
  const P = { ...query({ type: "integer" }), required: true };
  const required = Object.assign([], { $ref: "#/x-off/v" });
  const document = { ...contract([{ $ref: "#/components/parameters/P", required }], { components: { parameters: { P } } }), "x-off": { v: false } };
  expect((await refusal(createOpenAPIRequestValidator(document))).message).toContain("'required' beside a $ref");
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

describe("random descriptions", () => {
  const url = "https://example.invalid/shared.json";
  const names = ["A", "B", "C", "D"];
  /** What a reference leads to: its minimum, and whether a field or name beside a `$ref` on the way replaced something. */
  type Model = { minimum: number; bad: boolean };

  /** Parameters, path items, schemas and maps that refer to each other, in the description and an external document. */
  function generate(seed: number) {
    let state = seed;
    const roll = (sides: number) => {
      state = (state * 1103515245 + 12345) % 2147483648;
      return Math.floor((state / 2147483648) * sides);
    };
    const models = new Map<string, Model>();
    const own: Record<string, Json> = { schemas: {}, parameters: {}, pathItems: {} };
    const external: Record<string, Json> = { schemas: {}, parameters: {}, pathItems: {} };
    const sections: Record<string, Record<string, Json>> = { "#/components": own, [`${url}#`]: external };
    const extensions: Json = {};
    const pointer = (from: string, to: string) => (from === to && from.startsWith(url) ? "#" : to);
    /** A reference to one of the first `count` entries of a kind, perhaps through a map with names beside its `$ref`. */
    const refer = (home: string, kind: string, count: number) => {
      const to = home === "#/components" && roll(3) === 0 ? `${url}#` : home;
      const name = names[roll(count)]!;
      const model = models.get(`${to}/${kind}/${name}`)!;
      const $ref = `${pointer(home, to)}/${kind}/${name}`;
      if (to !== home || roll(4)) return { $ref, model };
      // Each document has its own maps: the description in extensions, the external one beside its other parts.
      const maps = home === "#/components" ? extensions : external;
      const map = `${home === "#/components" ? "x-map" : "map"}-${Object.keys(maps).length}`;
      const written = { schemas: { type: "integer", minimum: 1 }, parameters: query({ type: "integer", minimum: 1 }), pathItems: { get: ok } }[kind];
      const replaced = roll(8) === 0;
      maps[map] = { $ref: `${pointer(home, to)}/${kind}`, ...(replaced ? { [name]: written } : { Other: written }) };
      return { $ref: `#/${map}/${name}`, model: { ...model, bad: model.bad || replaced } };
    };
    /** A reference with, at times, a harmless field or one that replaces a limit beside it. */
    const beside = (home: string, kind: string, count: number, replacing: Json, harmless: Json) => {
      const { $ref, model } = refer(home, kind, count);
      const die = roll(16);
      const fields = die === 0 ? replacing : die < 7 ? harmless : {};
      return { value: { $ref, ...fields } as Json, model: { ...model, bad: model.bad || die === 0 } };
    };
    const schema = (home: string, count: number) => beside(home, "schemas", count, { minimum: 1 }, { description: "d" });
    const parameter = (home: string, count: number) =>
      beside(home, "parameters", count, roll(2) ? { required: false } : { schema: { type: "integer" } }, roll(2) ? { summary: "s" } : { description: "d" });
    const item = (home: string, count: number) => beside(home, "pathItems", count, roll(2) ? { parameters: [] } : { get: ok }, { summary: "s" });
    const wrap = (value: Json) => (roll(2) ? { get: { parameters: [value], ...ok } } : { parameters: [value], get: ok });

    for (const home of [`${url}#`, "#/components"]) {
      const add = (kind: string, name: string, { value, model }: { value: Json; model: Model }) => {
        sections[home]![kind]![name] = value;
        models.set(`${home}/${kind}/${name}`, model);
      };
      names.forEach((name, index) => {
        const minimum = 10 + 10 * roll(5);
        const self = { $ref: `${pointer(home, home)}/schemas/${name}`, ...(roll(2) ? { description: "d" } : {}) };
        const written = { type: "integer", minimum, ...(roll(home === "#/components" ? 3 : 12) ? {} : { $defs: { self } }) };
        add("schemas", name, index === 0 || !roll(3) ? { value: written, model: { minimum, bad: false } } : schema(home, index));
      });
      names.forEach((name, index) => {
        const { value, model } = schema(home, names.length);
        add("parameters", name, index === 0 || !roll(3) ? { value: { ...query(value), required: true }, model } : parameter(home, index));
      });
      names.forEach((name, index) => {
        const { value, model } = parameter(home, names.length);
        add("pathItems", name, index === 0 || !roll(3) ? { value: wrap(value), model } : item(home, index));
      });
    }
    return { own, external, extensions, wrap, item, parameter, roll };
  }

  it.each([1, 2, 3, 4])("are refused exactly when something on the way to a limit was replaced (%i)", async (start) => {
    const counts = { accepted: 0, refused: 0 };
    for (let round = 0; round < 25; round += 1) {
      const { own, external, extensions, wrap, item, parameter, roll } = generate(start * 1000 + round);
      const paths: Json = {};
      const expected = [0, 1, 2].map((index) => {
        const viaItem = roll(2) === 0;
        const { value, model } = viaItem ? item("#/components", names.length) : parameter("#/components", names.length);
        paths[`/v${index}`] = viaItem ? value : wrap(value);
        return model;
      });
      const document = { ...contract([], { components: own }), paths, ...extensions };
      const externalReferences = new Map([[url, JSON.stringify(external)]]);
      const shown = JSON.stringify({ document, external });
      const created = await createOpenAPIRequestValidator(document, { externalReferences }).catch((error: unknown) => error as Error);
      const plain = await validateAndDereferenceOpenAPI(document as unknown as OpenAPIDocument, { externalReferences });
      if (!plain.document) {
        // Some recursive schemas of an external document cannot be resolved, with or without a field beside a $ref.
        expect((created as Error).message, shown).toContain(plain.errors[0]?.message);
        continue;
      }
      const bad = expected.some((model) => model.bad);
      if (created instanceof Error) {
        expect(created.message, shown).toMatch(/beside a \$ref|a \$ref directly inside/);
        expect(bad, `${created.message} ${shown}`).toBe(true);
        counts.refused += 1;
        continue;
      }
      expect(bad, shown).toBe(false);
      counts.accepted += 1;
      expect(created.document, shown).toEqual(plain.document);
      for (const [index, { minimum }] of expected.entries()) {
        expect(get(created, `/v${index}`).valid, shown).toBe(false);
        expect(get(created, `/v${index}?q=${minimum - 1}`).valid, shown).toBe(false);
        expect(get(created, `/v${index}?q=${minimum}`).valid, shown).toBe(true);
      }
    }
    expect(counts.accepted).toBeGreaterThan(0);
    expect(counts.refused).toBeGreaterThan(0);
  }, 30_000);

  it("are refused always when a $ref on the way to a limit does not lead to an object", async () => {
    // Places that hold a value the field accepts, so that only the $ref is at fault.
    const values = { text: "a123456789", one: "1", list: [10, "integer"], number: 10, no: false, in: "query", style: "form", format: "int32", toText: { $ref: "#/x-values/text" }, toList: { $ref: "#/x-values/list" } };
    const numbers = ["number", "text/length", "list/0", "list/length", "list/constructor/length", "toText/length", "toList/0"];
    const texts = ["text", "text/0", "one/0", "toText/0"];
    const pointers: Record<string, string[]> = {
      type: ["list/1", "toList/1"], minimum: numbers, maximum: numbers, multipleOf: numbers, pattern: texts, format: ["format"], minLength: numbers, uniqueItems: ["no"],
      name: texts, in: ["in"], required: ["no"], style: ["style"], explode: ["no"],
    };
    const fields = Object.keys(pointers);
    const seen = { accepted: 0, refused: 0 };
    for (let round = 0; round < 60; round += 1) {
      const { own, external, extensions, roll } = generate(9000 + round);
      const field = fields[round % fields.length]!;
      const fitting = pointers[field]!;
      const reference = { $ref: `#/x-values/${fitting[roll(fitting.length)]}` };
      const parameter: Json = { ...query({ type: "integer", minimum: 10 }), required: true };
      const inParameter = Object.hasOwn(parameter, field) || field === "style" || field === "explode";
      const planted = inParameter ? { ...parameter, [field]: reference } : { ...parameter, schema: { ...(parameter.schema as Json), [field]: reference } };
      const hops = roll(4);
      const chain = (last: Json) => Object.fromEntries(Array.from({ length: hops + 1 }, (_value, hop) =>
        [`Hop${hop}`, hop === hops ? last : { $ref: `#/components/parameters/Hop${hop + 1}` }]));
      const document = (last: Json) => ({
        ...contract([{ $ref: "#/components/parameters/Hop0" }], { components: { ...own, parameters: { ...own.parameters, ...chain(last) } } }), ...extensions, "x-values": values,
      });
      const externalReferences = new Map([[url, JSON.stringify(external)]]);
      const sound = await createOpenAPIRequestValidator(document(parameter), { externalReferences }).catch((error: unknown) => error as Error);
      if (!(sound instanceof Error)) {
        seen.accepted += 1;
        expect(["/v?q=9", "/v?q=10"].map((path) => get(sound, path).valid)).toEqual([false, true]);
      }
      const shown = JSON.stringify({ document: document(planted), external });
      const created = await createOpenAPIRequestValidator(document(planted), { externalReferences }).catch((error: unknown) => error);
      expect(created, shown).toBeInstanceOf(OpenAPIRequestValidatorContractError);
      if ((created as Error).message.endsWith("its $ref does not lead to an object")) seen.refused += 1;
      else expect((created as Error).message, shown).toContain("Invalid OpenAPI document");
    }
    expect(seen.accepted).toBeGreaterThan(20);
    expect(seen.refused).toBeGreaterThan(20);
  }, 30_000);
});
