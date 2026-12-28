import type { OpenAIEmbeddings } from 'langfn/rag';
import { openAIRequestOptions, requestOpenAI } from '../langfn';
import type { Embedder } from '../types';

/**
 * OpenAI's limit on the tokens of all inputs of one embeddings request. A
 * token of the byte-level BPE encodings is at least one UTF-8 byte, so the
 * UTF-8 length of the inputs bounds their tokens from above.
 */
export const OPENAI_EMBEDDING_REQUEST_TOKENS = 300_000;

/** UTF-8 length of `text` (an unpaired surrogate counts as the 3 bytes of U+FFFD). */
function utf8Length(text: string): number {
  let bytes = text.length;
  for (let index = 0; index < text.length; index++) {
    const unit = text.charCodeAt(index);
    if (unit < 0x80) continue;
    if (unit < 0x800) { bytes += 1; continue; }
    if (unit >= 0xD800 && unit <= 0xDBFF && (text.charCodeAt(index + 1) & 0xFC00) === 0xDC00) index++;
    bytes += 2;
  }
  return bytes;
}

export class OpenAIEmbedder implements Embedder {
  private client?: Promise<OpenAIEmbeddings>;
  private readonly options;
  private readonly batchSize: number;

  constructor(config: { apiKey: string; model?: string; dims?: number; batchSize?: number }) {
    this.options = {
      ...openAIRequestOptions(config.apiKey),
      model: config.model || 'text-embedding-3-small',
      dimensions: config.dims,
    };
    this.batchSize = config.batchSize ?? 2048;
    if (!Number.isSafeInteger(this.batchSize) || this.batchSize < 1 || this.batchSize > 2048) {
      throw new RangeError('OpenAI embedding batchSize must be an integer between 1 and 2048');
    }
  }

  async embed(text: string): Promise<number[]> {
    const [embedding] = await this.embedRequest([text]);
    return embedding;
  }

  private async embedRequest(batch: string[]): Promise<number[][]> {
    this.client ??= import('langfn/rag').then(({ OpenAIEmbeddings }) => new OpenAIEmbeddings(this.options));
    const client = await this.client;
    try {
      return await requestOpenAI(() => client.embedDocuments(batch));
    } catch (error) {
      const { ProviderError } = await import('langfn');
      // LANG-12 validates count and indices in LangFn, with both counts in metadata.
      if (error instanceof ProviderError && error.provider === 'openai' &&
          error.metadata.expected === batch.length && typeof error.metadata.received === 'number') {
        throw new Error('MEMORY_EMBEDDING_RESPONSE_MISMATCH', { cause: error });
      }
      throw error;
    }
  }

  /**
   * Embeds `texts` in order, in requests of at most batchSize inputs whose
   * UTF-8 bytes (an upper bound of their tokens) stay within
   * OPENAI_EMBEDDING_REQUEST_TOKENS; a longer single input goes alone. A failed
   * request rejects the whole call.
   */
  async embedBatch(texts: string[]): Promise<number[][]> {
    const embeddings: number[][] = [];
    for (let offset = 0; offset < texts.length;) {
      let end = offset + 1;
      let tokens = utf8Length(texts[offset]);
      while (end < texts.length && end - offset < this.batchSize) {
        const next = utf8Length(texts[end]);
        if (tokens + next > OPENAI_EMBEDDING_REQUEST_TOKENS) break;
        tokens += next;
        end++;
      }
      const batch = texts.slice(offset, end);
      offset = end;
      embeddings.push(...await this.embedRequest(batch));
    }
    return embeddings;
  }
}
