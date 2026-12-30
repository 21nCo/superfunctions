import { describe, expect, it, vi } from "vitest";

import { OpenAIChatModel, type OpenAIConfig } from "../src/models/openai.js";
import { OpenAIEmbeddings, type OpenAIEmbeddingsConfig } from "../src/rag/openai.js";

const CHAT_ANSWER = JSON.stringify({ choices: [{ message: { content: "ok" } }] });
const messages = [{ role: "user" as const, content: "hello" }];

function fakeFetch(answer: string) {
  return vi.fn(async (_url: unknown, _init?: RequestInit) => new Response(answer));
}

function sent(fetchImpl: ReturnType<typeof fakeFetch>) {
  expect(fetchImpl).toHaveBeenCalledTimes(1);
  const [url, init] = fetchImpl.mock.calls[0];
  return { url: String(url), body: String(init?.body), headers: new Headers(init?.headers) };
}

const calls = {
  chat: {
    answer: CHAT_ANSWER,
    run: (model: OpenAIChatModel) => model.chat({ messages }),
    base: { model: "gpt-4o-mini", messages }
  },
  complete: {
    answer: CHAT_ANSWER,
    run: (model: OpenAIChatModel) => model.complete({ prompt: "hello" }),
    base: { model: "gpt-4o-mini", messages }
  },
  stream: {
    answer: "data: [DONE]\n\n",
    run: async (model: OpenAIChatModel) => {
      for await (const _event of model.stream({ prompt: "hello" })) {
        // Drain the stream so that the request is sent.
      }
    },
    base: { model: "gpt-4o-mini", messages, stream: true, stream_options: { include_usage: true } }
  }
};

describe.each(["chat", "complete", "stream"] as const)("OpenAIChatModel options through %s()", (method) => {
  const { answer, run, base } = calls[method];

  async function chatBody(options: OpenAIConfig): Promise<string> {
    const fetchImpl = fakeFetch(answer);
    await run(new OpenAIChatModel({ apiKey: "test-api-key", fetchImpl, ...options }));
    return sent(fetchImpl).body;
  }

  it("keeps the request body as it was without options", async () => {
    expect(await chatBody({})).toBe(JSON.stringify(base));
  });

  const schema = { type: "object", properties: { name: { type: "string" } } };
  it.each<[string, OpenAIConfig, Record<string, unknown>]>([
    ["temperature", { temperature: 0.7 }, { temperature: 0.7 }],
    ["temperature 0", { temperature: 0 }, { temperature: 0 }],
    ["maxTokens", { maxTokens: 200 }, { max_tokens: 200 }],
    ["json_object", { responseFormat: { type: "json_object" } }, { response_format: { type: "json_object" } }],
    [
      "json_schema",
      { responseFormat: { type: "json_schema", name: "person", schema, description: "A person", strict: true } },
      { response_format: { type: "json_schema", json_schema: { name: "person", schema, description: "A person", strict: true } } }
    ],
    [
      "json_schema with only the required fields",
      { responseFormat: { type: "json_schema", name: "person", schema } },
      { response_format: { type: "json_schema", json_schema: { name: "person", schema } } }
    ],
    [
      "all options together",
      { temperature: 0, maxTokens: 200, responseFormat: { type: "json_object" } },
      { temperature: 0, max_tokens: 200, response_format: { type: "json_object" } }
    ]
  ])("sends %s", async (_name, options, expected) => {
    expect(JSON.parse(await chatBody(options))).toEqual({ ...base, ...expected });
  });
});

describe("OpenAIEmbeddings options", () => {
  function setup(indexes: unknown[], options: OpenAIEmbeddingsConfig = {}) {
    const data = indexes.map((index) => ({ index, embedding: [index, 1] }));
    const fetchImpl = fakeFetch(JSON.stringify({ data }));
    return { fetchImpl, embeddings: new OpenAIEmbeddings({ apiKey: "test-api-key", fetchImpl, ...options }) };
  }

  it("keeps the request as it was without options", async () => {
    const { fetchImpl, embeddings } = setup([0]);
    await embeddings.embedDocuments(["a"]);
    const { url, body, headers } = sent(fetchImpl);
    expect(url).toBe("https://api.openai.com/v1/embeddings");
    expect(body).toBe(JSON.stringify({ input: ["a"], model: "text-embedding-3-small" }));
    expect([...headers.keys()].sort()).toEqual(["authorization", "content-type"]);
  });

  it("sends dimensions, organization and project", async () => {
    const { fetchImpl, embeddings } = setup([0], {
      model: "text-embedding-3-large",
      dimensions: 1536,
      organization: "test-organization",
      project: "test-project"
    });
    expect(await embeddings.embedQuery("a")).toEqual([0, 1]);
    const { body, headers } = sent(fetchImpl);
    expect(JSON.parse(body)).toEqual({ input: ["a"], model: "text-embedding-3-large", dimensions: 1536 });
    expect(headers.get("openai-organization")).toBe("test-organization");
    expect(headers.get("openai-project")).toBe("test-project");
  });

  it("sorts vectors that arrive in another order", async () => {
    const { embeddings } = setup([2, 0, 1]);
    expect(await embeddings.embedDocuments(["a", "b", "c"])).toEqual([[0, 1], [1, 1], [2, 1]]);
  });

  it.each<[string, unknown[]]>([
    ["a missing vector", [0]],
    ["a missing order number", [0, undefined]],
    ["a repeated order number", [0, 0]],
    ["an extra vector", [0, 1, 2]],
    ["an order number out of range", [0, 2]],
    ["order numbers that start at 1", [1, 2]],
    ["no vectors", []]
  ])("rejects an answer with %s", async (_name, indexes) => {
    const { embeddings } = setup(indexes);
    await expect(embeddings.embedDocuments(["a", "b"])).rejects.toMatchObject({
      code: "PROVIDER_ERROR",
      provider: "openai",
      metadata: { expected: 2, received: indexes.length }
    });
  });

  it.each<[string, unknown[]]>([
    ["no embedding", [{ index: 0 }]],
    ["a null embedding", [{ index: 0, embedding: null }]],
    ["an embedding that is not a list", [{ index: 0, embedding: "0,1" }]],
    ["an order number that is an object", [{ index: 0, embedding: [0, 1] }, { index: { toString: null }, embedding: [1, 1] }]],
    ["an empty entry", [null]]
  ])("rejects an answer that has %s", async (_name, data) => {
    const embeddings = new OpenAIEmbeddings({ apiKey: "test-api-key", fetchImpl: fakeFetch(JSON.stringify({ data })) });
    await expect(embeddings.embedDocuments(data.map(String))).rejects.toMatchObject({
      code: "PROVIDER_ERROR",
      metadata: { expected: data.length, received: data.length }
    });
  });

  it("rejects an entry without a vector when no text was sent", async () => {
    const embeddings = new OpenAIEmbeddings({ apiKey: "test-api-key", fetchImpl: fakeFetch('{"data":[null]}') });
    await expect(embeddings.embedDocuments([])).rejects.toMatchObject({ code: "PROVIDER_ERROR" });
  });

  it("compares the answer with the texts that were sent", async () => {
    const { embeddings } = setup([0]);
    const texts = ["a"];
    const pending = embeddings.embedDocuments(texts);
    texts.push("b");
    expect(await pending).toEqual([[0, 1]]);
  });

  it("rejects an answer without a list of vectors", async () => {
    const fetchImpl = fakeFetch("{}");
    const embeddings = new OpenAIEmbeddings({ apiKey: "test-api-key", fetchImpl });
    await expect(embeddings.embedQuery("a")).rejects.toMatchObject({ code: "PROVIDER_ERROR" });
  });
});
