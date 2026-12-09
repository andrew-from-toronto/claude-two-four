import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { clip, LocalAgents } from '../src/local-agents.js';
import type { ChatRequest, ChatResult, ModelClient } from '../src/model-client.js';

type Reply = (request: ChatRequest, signal: AbortSignal, onContent: (delta: string) => void) => Promise<ChatResult> | ChatResult;

let dir: string;
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'local-agents-'));
});
afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

const call = (name: string, args: object, id = `call-${name}`) => ({ id, type: 'function' as const, function: { name, arguments: JSON.stringify(args) } });
const say = (content: string, extra: Partial<ChatResult> = {}): Reply => () => ({ content, toolCalls: [], ...extra });
const use = (...calls: ReturnType<typeof call>[]): Reply => () => ({ content: '', toolCalls: calls });

function setup(replies: Reply[], context?: number) {
  const requests: ChatRequest[] = [];
  const client: ModelClient = {
    async chat(request, signal, onContent) {
      requests.push(structuredClone(request));
      const reply = replies.shift();
      if (!reply) throw new Error('no scripted reply');
      return reply(request, signal, onContent);
    },
    contextSize: async () => context,
    models: async () => [{ id: 'qwen4' }],
  };
  return { agents: new LocalAgents(dir, client, { defaultModel: 'qwen4', reportsDir: path.join(dir, 'reports'), version: 'test' }), requests };
}

const done = (agents: LocalAgents, id: string, cursor = 0) => agents.wait(id, cursor, undefined, { untilComplete: true });
const toolResults = (request: ChatRequest) => request.messages.flatMap((message) => message.role === 'tool' ? [message.content] : []);

it('runs tools until the model replies, then reports the final answer', async () => {
  await fs.writeFile(path.join(dir, 'a.txt'), 'alpha\nbeta\n');
  const { agents, requests } = setup([
    () => ({ content: '', toolCalls: [call('read', { file_path: 'a.txt' })], completionTokens: 20, generationMs: 200 }),
    say('a.txt has two lines', { completionTokens: 30, generationMs: 300 }),
  ]);
  const worker = await agents.spawn({ prompt: 'Read a.txt', effort: 'High' });
  expect(worker).toMatchObject({ status: 'running', sandbox: 'read-only', model: 'qwen4', effort: 'high' });
  expect(await done(agents, worker.agent_id)).toMatchObject({
    status: 'completed', messages: [{ turn: 1, phase: 'final_answer', text: 'a.txt has two lines' }], next_cursor: 1,
  });
  expect(requests[0]).toMatchObject({ model: 'qwen4', effort: 'high' });
  expect(agents.list()[0]!.stats).toMatchObject({ model_calls: 2, tool_calls: 1, generated_tokens: 50, tokens_per_second: 100 });
  expect(await agents.usage()).toMatch(/1 turns, .*2 model calls, 1 tool calls \(0 rejected, 0 failed\), 100 tok\/s/);
  expect(requests[0]!.messages[0]).toMatchObject({ role: 'system' });
  expect(requests[0]!.tools.map((tool) => (tool as { function: { name: string } }).function.name)).toEqual(['read', 'glob', 'search', 'ci', 'report_issue']);
  expect(toolResults(requests[1]!)).toEqual(['1\talpha\n2\tbeta']);
  expect(agents.stream(worker.agent_id).rows).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'tool', title: 'read a.txt', status: 'completed' })]));
});

it('keeps write tools out of read-only workers and confines edits to cwd', async () => {
  const { agents: readOnly, requests } = setup([use(call('edit', { edits: [{ file_path: 'new.txt', new_string: 'x' }] })), say('done')]);
  await done(readOnly, (await readOnly.spawn({ prompt: 'Edit' })).agent_id);
  expect(toolResults(requests[1]!)[0]).toMatch(/^edit is not available in read-only mode/);
  await expect(fs.stat(path.join(dir, 'new.txt'))).rejects.toThrow();

  const outside = path.join(os.tmpdir(), `outside-${Date.now()}.txt`);
  const { agents, requests: writes } = setup([
    use(call('edit', { edits: [{ file_path: 'inside.txt', new_string: 'ok' }, { file_path: outside, new_string: 'no' }] })),
    use(call('edit', { edits: [{ file_path: 'inside.txt', new_string: 'ok' }] })),
    say('done'),
  ]);
  await done(agents, (await agents.spawn({ prompt: 'Edit', sandbox: 'workspace-write' })).agent_id);
  expect(writes[0]!.tools.map((tool) => (tool as { function: { name: string } }).function.name)).toEqual(['read', 'glob', 'search', 'ci', 'edit', 'run', 'report_issue']);
  expect(toolResults(writes[1]!)[0]).toMatch(/^Refused: .*\n.*outside-/);
  expect(writes[0]!.messages[0]!.content).toMatch(/line endings are never why an edit fails/);
  expect(writes[0]!.messages[0]!.content).toMatch(/Use read, glob, search and edit for looking at and changing files, never shell commands/);
  await expect(fs.stat(outside)).rejects.toThrow();
  expect(await fs.readFile(path.join(dir, 'inside.txt'), 'utf8')).toBe('ok');
});

it('shows why an edit failed in the live view', async () => {
  await fs.writeFile(path.join(dir, 'a.txt'), 'alpha\n');
  const { agents } = setup([use(call('edit', { edits: [{ file_path: 'a.txt', old_string: 'missing', new_string: 'x' }] }, 'e1')), say('done')]);
  const worker = await agents.spawn({ prompt: 'Edit', sandbox: 'workspace-write' });
  await done(agents, worker.agent_id);
  expect(agents.stream(worker.agent_id).rows[0]).toMatchObject({ kind: 'fileChange', status: 'failed', text: expect.stringMatching(/^a\.txt\nNo files changed\..*old_string not found/s) });
});

it('files a worker report with every tool call of the turn and lists it on the result', async () => {
  await fs.writeFile(path.join(dir, 'a.txt'), 'alpha\r\n');
  const { agents, requests } = setup([
    use(call('edit', { edits: [{ file_path: 'a.txt', old_string: 'alpah', new_string: 'x' }] }, 'e1')),
    use(call('report_issue', { title: 'edit cannot find text', what_happened: 'edit said old_string not found', expected: 'a match' }, 'r1')),
    say('done'),
  ]);
  const worker = await agents.spawn({ prompt: 'Rename alpha', sandbox: 'workspace-write', name: 'rename' });
  const result = await done(agents, worker.agent_id);
  expect(requests[0]!.tools.map((tool) => (tool as { function: { name: string } }).function.name)).toContain('report_issue');
  expect(result.reports).toHaveLength(1);
  const report = await fs.readFile(result.reports![0]!, 'utf8');
  expect(report).toMatch(/^# edit cannot find text/);
  expect(report).toContain('Filed by the worker');
  expect(report).toContain('Expected: a match');
  expect(report).toContain('Rename alpha');
  expect(report).toContain('"old_string": "alpah"');
  expect(report).toMatch(/### 1\. edit: FAILED[\s\S]*old_string not found/);
  expect(toolResults(requests[2]!)[1]).toMatch(/^Report saved to .*reports/);
  expect(agents.list()[0]!.stats).toMatchObject({ tool_calls: 2, failed_tool_calls: 1 });
});

it('files a report itself when the same tool fails twice in a row, once per tool', async () => {
  const bad = (id: string) => use(call('read', { file_path: 'missing.txt' }, id));
  const { agents } = setup([bad('a'), bad('b'), bad('c'), say('gave up')]);
  const result = await done(agents, (await agents.spawn({ prompt: 'Read missing.txt' })).agent_id);
  expect(result.reports).toHaveLength(1);
  const report = await fs.readFile(result.reports![0]!, 'utf8');
  expect(report).toMatch(/^# read failed 2 times in a row/);
  expect(report).toContain('local-agents plugin automatically');
  expect(report).toContain('## Tool calls this turn (2)');
});

it('does not auto-report commands that ran and exited non-zero', async () => {
  const fail = (id: string) => use(call('run', { command: 'exit 3', shell: 'bash' }, id));
  const { agents } = setup([fail('a'), fail('b'), say('tests still fail')]);
  const result = await done(agents, (await agents.spawn({ prompt: 'Run the tests', sandbox: 'workspace-write' })).agent_id);
  expect(result.stats).toMatchObject({ tool_calls: 2, failed_tool_calls: 2 });
  expect(result.reports).toBeUndefined();
});

it('returns invalid tool arguments to the model instead of failing the turn', async () => {
  const bad = { id: 'bad', type: 'function' as const, function: { name: 'read', arguments: '{"file_path":' } };
  const { agents, requests } = setup([() => ({ content: '', toolCalls: [bad] }), use(call('read', {})), say('gave up')]);
  expect(await done(agents, (await agents.spawn({ prompt: 'Read' })).agent_id)).toMatchObject({ status: 'completed' });
  expect(toolResults(requests[1]!)[0]).toMatch(/not valid JSON/);
  expect(toolResults(requests[2]!)[1]).toMatch(/Invalid arguments for read/);
  expect(agents.list()[0]!.stats).toMatchObject({ model_calls: 3, tool_calls: 2, rejected_tool_calls: 2, failed_tool_calls: 0 });
});

it('adds steering messages before the next model call and posts commentary', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const { agents, requests } = setup([
    async () => {
      await gate;
      return { content: 'Looking at the tests first.', toolCalls: [call('glob', { patterns: ['*'] })] };
    },
    say('Done, focused on errors'),
  ]);
  const worker = await agents.spawn({ prompt: 'Review' });
  expect(await agents.send(worker.agent_id, 'Focus on errors')).toMatchObject({ delivery: 'steered' });
  release();
  const result = await done(agents, worker.agent_id);
  expect(result.messages).toEqual([
    { turn: 1, phase: 'commentary', text: 'Looking at the tests first.' },
    { turn: 1, phase: 'final_answer', text: 'Done, focused on errors' },
  ]);
  expect(requests[1]!.messages.at(-1)).toEqual({ role: 'user', content: 'Focus on errors' });

  expect(await agents.send(worker.agent_id, 'One more thing')).toMatchObject({ delivery: 'new_turn', turn: 2 });
});

it('interrupts a turn, closes its open tool calls and accepts a follow-up', async () => {
  const { agents, requests } = setup([
    use(call('run', { command: 'echo hi' }, 'r1'), call('glob', { patterns: ['*'] }, 'g1')),
    (_request, signal) => new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason))),
    say('resumed'),
  ]);
  const worker = await agents.spawn({ prompt: 'Work', sandbox: 'workspace-write' });
  await new Promise((resolve) => setTimeout(resolve, 50));
  while (requests.length < 2) await new Promise((resolve) => setTimeout(resolve, 20));
  expect(agents.stop(worker.agent_id)).toMatchObject({ status: 'stopping' });
  expect(await done(agents, worker.agent_id)).toMatchObject({ status: 'interrupted' });
  await agents.send(worker.agent_id, 'Continue');
  expect(await done(agents, worker.agent_id)).toMatchObject({ status: 'completed', turn: 2 });
  const history = requests[2]!.messages;
  expect(history.filter((message) => message.role === 'tool').map((message) => (message as { tool_call_id: string }).tool_call_id)).toEqual(['r1', 'g1']);
  expect(history.at(-1)).toEqual({ role: 'user', content: 'Continue' });
});

it('reports server errors as a failed turn', async () => {
  const { agents } = setup([() => { throw new Error('Could not reach the model server'); }]);
  expect(await done(agents, (await agents.spawn({ prompt: 'x' })).agent_id)).toMatchObject({ status: 'failed', error: 'Could not reach the model server' });
});

it('elides the oldest tool results when the request nears the context size', async () => {
  await fs.writeFile(path.join(dir, 'big.txt'), Array(60).fill('x'.repeat(50)).join('\n'));
  const read = (n: number) => use(call('read', { file_path: 'big.txt' }, `read-${n}`));
  const replies: Reply[] = [];
  for (let i = 0; i < 7; i++) {
    const next = read(i);
    replies.push((request) => ({ ...next(request, new AbortController().signal, () => {}) as ChatResult, promptTokens: JSON.stringify(request.messages).length / 4 }));
  }
  replies.push(say('done'));
  const { agents, requests } = setup(replies, 4_000);
  await done(agents, (await agents.spawn({ prompt: 'Read big.txt repeatedly' })).agent_id);
  const last = toolResults(requests.at(-1)!);
  expect(last).toHaveLength(7);
  expect(last.map((text) => text.startsWith('[Earlier tool output removed') ? 'elided' : /^ 1\t/.test(text) ? 'kept' : text))
    .toEqual(['elided', 'elided', 'elided', 'kept', 'kept', 'kept', 'kept']);
});

it('trims older tool results and retries once when the server runs out of context', async () => {
  await fs.writeFile(path.join(dir, 'a.txt'), 'alpha\n');
  const reads = Array.from({ length: 6 }, (_, i) => use(call('read', { file_path: 'a.txt' }, `r${i}`)));
  const overflow: Reply = () => { throw new Error('Model server error: Context size has been exceeded.'); };
  const { agents, requests } = setup([...reads, overflow, say('done')], 100_000);
  const result = await done(agents, (await agents.spawn({ prompt: 'Read a.txt six times' })).agent_id);
  expect(result).toMatchObject({ status: 'completed', messages: [{ phase: 'final_answer', text: 'done' }] });
  const retried = toolResults(requests.at(-1)!);
  // These requests are tiny, so one trimmed result already brings the estimate under half the context.
  expect(retried.map((text) => text.startsWith('[Earlier tool output removed'))).toEqual([true, false, false, false, false, false]);
  expect(agents.stream(result.agent_id).rows).toEqual(expect.arrayContaining([expect.objectContaining({ title: 'context', text: expect.stringMatching(/trimmed 1 older tool result and retried/) })]));
});

it('fails the turn with the likely cause when trimming cannot make room', async () => {
  const overflow: Reply = () => { throw new Error('Model server error: Context size has been exceeded.'); };
  const { agents } = setup([overflow]);
  const result = await done(agents, (await agents.spawn({ prompt: 'x' })).agent_id);
  expect(result).toMatchObject({ status: 'failed', error: expect.stringMatching(/Context size has been exceeded\. Nothing older was left to trim; other workers/) });
});

it('clips long tool output, keeping the head and tail', () => {
  const text = `${'a'.repeat(50)}${'b'.repeat(50)}`;
  const clipped = clip(text, 20);
  expect(clipped).toMatch(/^a{14}\n\n\[\.\.\. 80 characters cut \.\.\.\]\n\nb{6}$/);
});

it('names the server\'s first model when none is configured, for proxies that route by model', async () => {
  const requests: ChatRequest[] = [];
  const contextModels: Array<string | undefined> = [];
  const client: ModelClient = {
    async chat(request) { requests.push(request); return { content: 'hi', toolCalls: [] }; },
    contextSize: async (model) => { contextModels.push(model); return 131_072; },
    models: async () => [{ id: 'qwen4' }, { id: 'other' }],
  };
  const agents = new LocalAgents(dir, client, { reportsDir: path.join(dir, 'reports') });
  await done(agents, (await agents.spawn({ prompt: 'x' })).agent_id);
  await done(agents, (await agents.spawn({ prompt: 'y', model: 'other' })).agent_id);
  expect(requests.map((r) => r.model)).toEqual(['qwen4', 'other']);
  expect(await agents.usage()).toMatch(/Context per worker: 131072 tokens/);
  expect(contextModels).toEqual(['qwen4']);
});

it('rejects unknown agents and a missing cwd', async () => {
  const { agents } = setup([]);
  await expect(agents.spawn({ prompt: 'x', cwd: 'missing' })).rejects.toThrow(/cwd not found/);
  await expect(agents.send('nope', 'x')).rejects.toThrow(/Unknown local agent/);
  expect(await agents.models()).toEqual({ default: 'qwen4', models: [{ id: 'qwen4' }] });
});
