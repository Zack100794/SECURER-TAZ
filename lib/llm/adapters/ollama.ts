import { LLMAdapter, LLMMessage, LLMResponse, GenerateOptions } from '../types';
import { z } from 'zod';

// Context window (prompt + output tokens). Ollama's default is small (2k-4k
// depending on version), which can silently truncate long structured replies.
// Kept constant so Ollama doesn't reload the model between calls.
const OLLAMA_NUM_CTX = 16_384;

export class OllamaAdapter implements LLMAdapter {
  private baseUrl: string;
  private model: string;
  private timeoutMs: number;

  constructor(baseUrl: string, model: string, timeoutMs = 600_000) {
    this.baseUrl = baseUrl;
    this.model = model;
    this.timeoutMs = timeoutMs;
  }

  async generate(messages: LLMMessage[], options?: GenerateOptions): Promise<LLMResponse> {
    try {
      const response = await fetch(`${this.baseUrl}/api/chat`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        signal: AbortSignal.timeout(this.timeoutMs),
        body: JSON.stringify({
          model: this.model,
          format: options?.schema ? z.toJSONSchema(options.schema) : undefined,
          messages: messages.map((msg) => ({
            role: msg.role,
            content: msg.content,
          })),
          stream: true,
          options: {
            temperature: options?.temperature ?? 0.7,
            num_predict: options?.maxTokens ?? 2000,
            num_ctx: OLLAMA_NUM_CTX,
          },
        }),
      });

      if (!response.ok) {
        const errorText = await response.text();
        throw new Error(`Ollama API error: ${response.status} ${errorText}`);
      }

      if (!response.body) {
        throw new Error('Ollama returned an empty response stream');
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let content = '';
      let promptTokens = 0;
      let completionTokens = 0;
      let doneReason: string | undefined;

      const processLine = (line: string) => {
        if (!line.trim()) return;

        const chunk = JSON.parse(line);
        if (chunk.error) {
          throw new Error(`Ollama stream error: ${chunk.error}`);
        }

        content += chunk.message?.content || '';
        promptTokens = chunk.prompt_eval_count ?? promptTokens;
        completionTokens = chunk.eval_count ?? completionTokens;
        if (chunk.done) doneReason = chunk.done_reason;
      };

      try {
        while (true) {
          const { done, value } = await reader.read();
          if (value) {
            buffer += decoder.decode(value, { stream: true });
          }
          if (done) {
            buffer += decoder.decode();
          }

          const lines = buffer.split('\n');
          buffer = lines.pop() || '';
          lines.forEach(processLine);

          if (done) {
            processLine(buffer);
            break;
          }
        }
      } finally {
        reader.releaseLock();
      }

      let parsed = undefined;
      if (options?.schema) {
        if (doneReason === 'length') {
          throw new Error(
            `output was truncated after ${completionTokens} tokens (limit: ${options.maxTokens ?? 2000}) ` +
              `before the JSON was complete. Increase maxTokens or ask the model for a shorter response.`
          );
        }
        if (!content) {
          throw new Error('Ollama returned an empty structured response');
        }
        parsed = options.schema.parse(JSON.parse(content));
      }

      return {
        content,
        parsed,
        usage: {
          promptTokens,
          completionTokens,
          totalTokens: promptTokens + completionTokens,
        },
      };
    } catch (error) {
      console.error('Ollama adapter error:', error);
      const message =
        error instanceof Error && error.name === 'TimeoutError'
          ? `request exceeded the ${this.timeoutMs / 1000}s timeout`
          : error instanceof Error
            ? error.message
            : 'Unknown error';
      throw new Error(`Failed to generate response from Ollama: ${message}`);
    }
  }
}
