import { getTransportClient, type TransportClient } from "../models/transport.js";
import { raiseForStatus } from "../models/openai.js";
import { NotConfiguredError, ProviderError } from "../core/errors.js";
import { Embeddings } from "./base.js";

export interface OpenAIEmbeddingsConfig {
  apiKey?: string;
  model?: string;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  timeout?: number;
  /** Numbers per vector (`text-embedding-3` models); the model's own size when left out. */
  dimensions?: number;
  /** Sent as the `openai-organization` header; a custom `transport` sets its own headers. */
  organization?: string;
  /** Sent as the `openai-project` header; a custom `transport` sets its own headers. */
  project?: string;
  transport?: () => TransportClient;
}

export class OpenAIEmbeddings extends Embeddings {
  private readonly transport: () => TransportClient;
  private model: string;
  private baseUrl: string;
  private readonly dimensions?: number;

  constructor(config: OpenAIEmbeddingsConfig) {
    super();
    this.transport = config.transport ?? (() => {
      if (!config.apiKey) throw new NotConfiguredError("OpenAI API key is required");
      const headers: Record<string, string> = { authorization: `Bearer ${config.apiKey}`, "content-type": "application/json" };
      if (config.organization) headers["openai-organization"] = config.organization;
      if (config.project) headers["openai-project"] = config.project;
      return getTransportClient({ baseUrl: this.baseUrl, timeout: config.timeout ?? 60_000, fetchImpl: config.fetchImpl, headers });
    });
    this.model = config.model || "text-embedding-3-small";
    this.baseUrl = config.baseUrl || "https://api.openai.com/v1";
    this.dimensions = config.dimensions;
  }

  async embedQuery(text: string): Promise<number[]> {
    const res = await this.embedDocuments([text]);
    return res[0];
  }

  async embedDocuments(texts: string[]): Promise<number[][]> {
    const count = texts.length;
    const response = await this.transport().request("/embeddings", {
      method: "POST",
      body: JSON.stringify({
        input: texts,
        model: this.model,
        ...(this.dimensions !== undefined ? { dimensions: this.dimensions } : {})
      })
    });

    await raiseForStatus("openai", response);

    const data = await response.json();
    return orderedEmbeddings(data?.data, count);
  }
}

/** The vectors in the order of the texts; throws unless every text has exactly one. */
function orderedEmbeddings(items: unknown, count: number): number[][] {
  const received: unknown[] = Array.isArray(items) ? items : [];
  const ordered = received.filter(isIndexedEmbedding).sort((left, right) => left.index - right.index);
  if (received.length !== count || ordered.length !== count || ordered.some((item, position) => item.index !== position)) {
    throw new ProviderError("OpenAI embeddings response does not match the input texts", {
      provider: "openai",
      metadata: { expected: count, received: received.length }
    });
  }
  return ordered.map((item) => item.embedding);
}

function isIndexedEmbedding(item: unknown): item is { index: number; embedding: number[] } {
  const { index, embedding } = (item ?? {}) as Record<string, unknown>;
  return Number.isInteger(index) && Array.isArray(embedding);
}
