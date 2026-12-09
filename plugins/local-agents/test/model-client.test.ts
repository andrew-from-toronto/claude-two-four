import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, expect, it } from 'vitest';
import { OpenAiCompatibleClient } from '../src/model-client.js';

let server: http.Server | undefined;
afterEach(() => new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve())));

async function serve(handler: http.RequestListener): Promise<string> {
  server = http.createServer(handler);
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server!.address() as AddressInfo).port}/v1`;
}

it('streams content, assembles split tool calls and reads usage', async () => {
  let body: Record<string, unknown> = {};
  const url = await serve((request, response) => {
    let raw = '';
    request.on('data', (chunk) => { raw += chunk; });
    request.on('end', () => {
      body = JSON.parse(raw);
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      const chunks = [
        { choices: [{ delta: { reasoning_content: 'thinking' } }] },
        { choices: [{ delta: { content: 'Let me ' } }] },
        { choices: [{ delta: { content: 'check.' } }] },
        { choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'read', arguments: '{"file_' } }] } }] },
        { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'path":"a"}' } }] } }] },
        { choices: [{ delta: { tool_calls: [{ index: 1, function: { name: 'glob', arguments: '{}' } }] } }] },
        { choices: [], usage: { prompt_tokens: 120, completion_tokens: 30 }, timings: { prompt_ms: 40, predicted_ms: 250 } },
      ];
      // Split one event across writes to exercise buffering.
      const text = chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n';
      response.write(text.slice(0, 37));
      response.end(text.slice(37));
    });
  });
  const deltas: string[] = [];
  const result = await new OpenAiCompatibleClient(url).chat(
    { messages: [{ role: 'user', content: 'hi' }], tools: [], model: 'qwen4', effort: 'none' },
    new AbortController().signal,
    (delta) => deltas.push(delta),
  );
  expect(deltas).toEqual(['Let me ', 'check.']);
  expect(result).toEqual({
    content: 'Let me check.',
    toolCalls: [
      { id: 'c1', type: 'function', function: { name: 'read', arguments: '{"file_path":"a"}' } },
      { id: 'call_1', type: 'function', function: { name: 'glob', arguments: '{}' } },
    ],
    promptTokens: 120,
    completionTokens: 30,
    promptMs: 40,
    generationMs: 250,
  });
  expect(body).toMatchObject({ stream: true, model: 'qwen4', reasoning_effort: 'none', chat_template_kwargs: { enable_thinking: false } });
});

it('reads the context size from /props beside the /v1 API and falls back when unavailable', async () => {
  const url = await serve((request, response) => {
    if (request.url === '/props') response.end(JSON.stringify({ default_generation_settings: { n_ctx: 65536 } }));
    else if (request.url === '/props?model=qwen4') response.writeHead(404).end('loading');
    else if (request.url === '/v1/models') response.end(JSON.stringify({ data: [
      { id: 'qwen4', meta: { n_ctx: 65536 } },
      { id: 'qwen4-mtp', name: 'qwen4-mtp', description: 'Faster on code', context_length: 131072, status: { value: 'unloaded' } },
    ] }));
    else response.writeHead(404).end('missing');
  });
  const client = new OpenAiCompatibleClient(url, 8192);
  expect(await client.contextSize()).toBe(65536);
  expect(await client.contextSize('qwen4')).toBe(8192);
  expect(await client.models()).toEqual([
    { id: 'qwen4', context: 65536 },
    { id: 'qwen4-mtp', description: 'Faster on code', context: 131072, status: 'unloaded' },
  ]);
  expect(await new OpenAiCompatibleClient(`${url}/nested`, 8192).contextSize()).toBe(8192);
});

it('explains an unreachable server and surfaces error responses', async () => {
  await expect(new OpenAiCompatibleClient('http://127.0.0.1:1/v1').models()).rejects.toThrow(/Could not reach the model server.*Is llama-server running/);
  const url = await serve((_request, response) => response.writeHead(400).end('context size exceeded'));
  await expect(new OpenAiCompatibleClient(url).chat({ messages: [], tools: [] }, new AbortController().signal, () => {}))
    .rejects.toThrow('Model server returned 400 for /chat/completions: context size exceeded');
});
