import type { Message } from 'langfn';
import type { OpenAIConfig } from 'langfn/models';
import { openAIRequestOptions, requestOpenAI } from '../langfn';
import type { LLMProvider } from '../types';

export class OpenAILLM implements LLMProvider {
  private readonly options: OpenAIConfig;

  constructor(config: { apiKey: string; model?: string; temperature?: number; maxTokens?: number }) {
    this.options = {
      ...openAIRequestOptions(config.apiKey),
      model: config.model || 'gpt-4o-mini',
      temperature: config.temperature || 0,
      maxTokens: config.maxTokens,
    };
  }

  private async chat(messages: Message[], responseFormat?: OpenAIConfig['responseFormat']): Promise<string> {
    const { OpenAIChatModel } = await import('langfn/models');
    const response = await requestOpenAI(fetchImpl =>
      new OpenAIChatModel({ ...this.options, responseFormat, fetchImpl }).chat({ messages }),
    );
    return response.message.content;
  }

  async generate(prompt: string): Promise<string> {
    return (await this.chat([{ role: 'user', content: prompt }])) || '';
  }

  async generateJSON<T>(prompt: string, schema?: any): Promise<T> {
    const content = await this.chat([
      { role: 'system', content: 'You are a helpful assistant that outputs JSON.' },
      { role: 'user', content: prompt },
    ], schema
      ? { type: 'json_schema', name: 'memoryfn_output', strict: true, schema }
      : { type: 'json_object' });
    return JSON.parse(content || '{}') as T;
  }
}
