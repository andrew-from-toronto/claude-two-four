export interface ToolCall { id: string; type: 'function'; function: { name: string; arguments: string } }
export type ChatMessage =
  | { role: 'system' | 'user'; content: string }
  | { role: 'assistant'; content: string | null; tool_calls?: ToolCall[] }
  | { role: 'tool'; tool_call_id: string; content: string };

export interface ChatRequest {
  messages: ChatMessage[];
  tools: object[];
  model?: string | undefined;
  effort?: string | undefined;
}

export interface ChatResult {
  content: string;
  toolCalls: ToolCall[];
  promptTokens?: number;
  completionTokens?: number;
  /** llama-server timings: time spent reading the prompt and generating. */
  promptMs?: number;
  generationMs?: number;
}

export interface ModelInfo {
  id: string;
  name?: string;
  description?: string;
  context?: number;
  status?: string;
}

type ModelEntry = {
  id: string;
  name?: string;
  description?: string;
  context_length?: number;
  meta?: { n_ctx?: number };
  status?: { value?: string };
};

export interface ModelClient {
  chat(request: ChatRequest, signal: AbortSignal, onContent: (delta: string) => void): Promise<ChatResult>;
  contextSize(model?: string): Promise<number | undefined>;
  models(): Promise<ModelInfo[]>;
}

type Chunk = {
  choices?: Array<{ delta?: { content?: string | null; tool_calls?: Array<{ index?: number; id?: string; function?: { name?: string; arguments?: string } }> } }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number };
  timings?: { prompt_n?: number; cache_n?: number; predicted_n?: number; prompt_ms?: number; predicted_ms?: number };
  error?: { message?: string };
};

async function* sseData(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let buffer = '';
  for await (const bytes of body) {
    buffer += decoder.decode(bytes, { stream: true });
    let end: number;
    while ((end = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, end).trim();
      buffer = buffer.slice(end + 1);
      if (line.startsWith('data:')) yield line.slice(5).trim();
    }
  }
  const last = buffer.trim();
  if (last.startsWith('data:')) yield last.slice(5).trim();
}

/** Client for an OpenAI-compatible chat server such as llama-server. */
export class OpenAiCompatibleClient implements ModelClient {
  private readonly base: string;

  constructor(baseUrl: string, private readonly fallbackContext?: number) {
    this.base = baseUrl.replace(/\/+$/, '');
  }

  async chat({ messages, tools, model, effort }: ChatRequest, signal: AbortSignal, onContent: (delta: string) => void): Promise<ChatResult> {
    const body = {
      messages, tools, stream: true, stream_options: { include_usage: true },
      ...(model && { model }),
      ...(effort && { reasoning_effort: effort }),
      // Qwen-style templates switch thinking with enable_thinking rather than reasoning_effort.
      ...(effort === 'none' && { chat_template_kwargs: { enable_thinking: false } }),
    };
    const response = await this.fetch('/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal });
    if (!response.body) throw new Error('Model server sent no response body');
    let content = '';
    const calls: ToolCall[] = [];
    const result: ChatResult = { content: '', toolCalls: calls };
    for await (const data of sseData(response.body)) {
      if (data === '[DONE]') break;
      const chunk = JSON.parse(data) as Chunk;
      if (chunk.error) throw new Error(`Model server error: ${chunk.error.message ?? data}`);
      const delta = chunk.choices?.[0]?.delta;
      if (delta?.content) {
        content += delta.content;
        onContent(delta.content);
      }
      for (const part of delta?.tool_calls ?? []) {
        const index = part.index ?? calls.length;
        const call = calls[index] ??= { id: '', type: 'function', function: { name: '', arguments: '' } };
        if (part.id) call.id = part.id;
        if (part.function?.name) call.function.name += part.function.name;
        if (part.function?.arguments) call.function.arguments += part.function.arguments;
      }
      if (chunk.timings?.predicted_ms !== undefined) {
        result.promptMs = chunk.timings.prompt_ms;
        result.generationMs = chunk.timings.predicted_ms;
      }
      if (chunk.usage?.prompt_tokens !== undefined) {
        result.promptTokens = chunk.usage.prompt_tokens;
        result.completionTokens = chunk.usage.completion_tokens;
      } else if (chunk.timings?.prompt_n !== undefined && result.promptTokens === undefined) {
        result.promptTokens = chunk.timings.prompt_n + (chunk.timings.cache_n ?? 0);
        result.completionTokens = chunk.timings.predicted_n;
      }
    }
    result.content = content;
    result.toolCalls = calls.filter(Boolean).map((call, i) => ({ ...call, id: call.id || `call_${i}` }));
    return result;
  }

  // A proxy such as llama-swap answers /props only for the model named in the query; llama-server ignores it.
  async contextSize(model?: string): Promise<number | undefined> {
    try {
      const props = await (await this.fetch(`/props${model ? `?model=${encodeURIComponent(model)}` : ''}`, {}, true)).json() as { default_generation_settings?: { n_ctx?: number } };
      return props.default_generation_settings?.n_ctx ?? this.fallbackContext;
    } catch {
      return this.fallbackContext;
    }
  }

  // A proxy such as llama-swap adds each model's description, context and whether it's loaded; llama-server gives the id.
  async models(): Promise<ModelInfo[]> {
    const page = await (await this.fetch('/models', {})).json() as { data?: ModelEntry[] };
    return (page.data ?? []).map((entry) => ({
      id: entry.id,
      ...(entry.name && entry.name !== entry.id && { name: entry.name }),
      ...(entry.description && { description: entry.description }),
      ...((entry.context_length ?? entry.meta?.n_ctx) && { context: entry.context_length ?? entry.meta?.n_ctx }),
      ...(entry.status?.value && { status: entry.status.value }),
    }));
  }

  // llama-server serves /props beside the /v1 API rather than under it.
  private async fetch(route: string, init: RequestInit, serverRoot = false): Promise<Response> {
    const url = `${serverRoot ? this.base.replace(/\/v1$/, '') : this.base}${route}`;
    let response: Response;
    try {
      response = await fetch(url, init);
    } catch (error) {
      if (init.signal?.aborted) throw error;
      throw new Error(`Could not reach the model server at ${url}: ${error instanceof Error ? error.message : String(error)}. Is llama-server running?`);
    }
    if (!response.ok) throw new Error(`Model server returned ${response.status} for ${route}: ${(await response.text()).slice(0, 500)}`);
    return response;
  }
}
