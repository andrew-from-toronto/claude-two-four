import { randomUUID } from 'node:crypto';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { LiveStream } from './live-stream.js';
import type { ChatMessage, ModelClient } from './model-client.js';
import { type CallRecord, defaultReportsDir, REPORT_TOOL_NAME, reportSpec, reportTool, writeReport } from './reports.js';
import { type Mode, prepareCall, toolDefinitions } from './worker-tools.js';

type Status = 'running' | 'stopping' | 'completed' | 'interrupted' | 'failed';
type Message = { turn: number; phase: 'commentary' | 'final_answer'; text: string };
type Stats = {
  startedAt: number;
  endedAt?: number;
  modelCalls: number;
  toolCalls: number;
  rejectedToolCalls: number;
  failedToolCalls: number;
  generatedTokens: number;
  generationMs: number;
  promptMs: number;
};
type Turn = {
  number: number;
  status: Status;
  error?: string;
  abort: AbortController;
  waiters: Set<() => void>;
  stream: LiveStream;
  stats: Stats;
  task: string;
  calls: CallRecord[];
  reports: string[];
  failStreak: { name: string; count: number };
  autoReported: Set<string>;
};
type Agent = {
  id: string;
  name?: string;
  cwd: string;
  model?: string;
  effort?: string;
  sandbox: Mode;
  history: ChatMessage[];
  queued: string[];
  turn: Turn;
  turns: Stats[];
  messages: Message[];
  usage: { promptTokens: number; completionTokens: number; contextTokens: number };
  // Tokens per character of the last request, to estimate the next one's size before sending it.
  density?: number;
  closed?: boolean;
  waiters: Set<() => void>;
};

export interface SpawnSpec {
  prompt: string;
  name?: string;
  cwd?: string;
  model?: string;
  effort?: string;
  sandbox?: Mode;
}

export interface LocalAgentsOptions {
  defaultModel?: string | undefined;
  reportsDir?: string;
  version?: string;
}

export const MAX_STEPS = 200;
const AUTO_REPORT_AFTER = 2;
export const MAX_TOOL_CHARS = 30_000;
const KEEP_RECENT_TOOL_RESULTS = 4;
const CONTEXT_EXCEEDED = /context size has been exceeded|exceeds? the (available )?context/i;
// Used to estimate a request's size before the server has reported a real token count.
const FALLBACK_TOKENS_PER_CHAR = 0.3;
const ELIDED = '[Earlier tool output removed to save context. Run the tool again if you still need it.]';
const INTERRUPTED = 'Interrupted before this tool ran.';

const active = (turn: Turn) => turn.status === 'running' || turn.status === 'stopping';
const newTurn = (number: number, task: string): Turn => ({
  number, status: 'running', abort: new AbortController(), waiters: new Set(), stream: new LiveStream(),
  task, calls: [], reports: [], failStreak: { name: '', count: 0 }, autoReported: new Set(),
  stats: { startedAt: Date.now(), modelCalls: 0, toolCalls: 0, rejectedToolCalls: 0, failedToolCalls: 0, generatedTokens: 0, generationMs: 0, promptMs: 0 },
});

function summarize(all: Stats[]) {
  const sum = (key: Exclude<keyof Stats, 'startedAt' | 'endedAt'>) => all.reduce((total, stats) => total + stats[key], 0);
  const generationMs = sum('generationMs');
  return {
    wall_seconds: Math.round(all.reduce((total, { startedAt, endedAt }) => total + ((endedAt ?? Date.now()) - startedAt), 0) / 100) / 10,
    model_calls: sum('modelCalls'),
    tool_calls: sum('toolCalls'),
    rejected_tool_calls: sum('rejectedToolCalls'),
    failed_tool_calls: sum('failedToolCalls'),
    generated_tokens: sum('generatedTokens'),
    tokens_per_second: generationMs ? Math.round((sum('generatedTokens') / generationMs) * 10_000) / 10 : undefined,
    prompt_seconds: Math.round(sum('promptMs') / 100) / 10,
  };
}
const chars = (messages: ChatMessage[]) => messages.reduce((sum, message) => sum + JSON.stringify(message).length, 0);

export function clip(text: string, limit = MAX_TOOL_CHARS): string {
  if (text.length <= limit) return text;
  const head = Math.floor(limit * 0.7);
  const tail = limit - head;
  return `${text.slice(0, head)}\n\n[... ${text.length - limit} characters cut ...]\n\n${text.slice(-tail)}`;
}

function systemPrompt(agent: Agent): string {
  const access = agent.sandbox === 'workspace-write'
    ? 'You can read anything, edit files inside the working directory, and run shell commands.\n\nUse read, glob, search and edit for looking at and changing files, never shell commands like Get-Content, Select-String, cat, grep, sed or scripts that write files. Use run for builds, tests, git and other programs, and fall back to it for files only when these tools cannot do what you need.\n\nWhen you edit, copy old_string exactly from the file as read shows it, without the line number and tab in front of each line. If an edit fails, its error shows the closest lines: read those lines again and retry with their exact text. edit treats CRLF and LF line endings as equal, so line endings are never why an edit fails. If it still fails after two retries, you may make the change with a script through run, but then your final answer must say which change you scripted and quote the last edit error, so Claude can review it.'
    : 'You are read-only: you can read and search files and CI results, but cannot edit files or run commands. If the task needs changes, describe them instead.';
  return [
    'You are a subagent working for Claude, a coding agent, on this computer. User messages come from Claude, not a human.',
    `Working directory: ${agent.cwd}. Platform: ${process.platform}. Date: ${new Date().toISOString().slice(0, 10)}.`,
    access,
    'Use the tools to look at the actual code rather than guessing. Batch work: search takes several patterns at once, and edit takes many edits in one call.',
    `If a tool fails in a way you cannot explain, or you work around a tool, call ${REPORT_TOOL_NAME}: say what you did and what came back, not a guessed cause. It attaches your tool calls for Claude to investigate. Then carry on with the task.`,
    'When you are done, reply without calling a tool. That reply goes back to Claude: report what you found or changed, concisely, with file paths and line numbers, or ask for what you need to continue.',
  ].join('\n\n');
}

// The chat API rejects an assistant tool call that has no matching tool result.
function closeOpenToolCalls(history: ChatMessage[]): void {
  const index = history.findLastIndex((message) => message.role === 'assistant');
  const assistant = history[index];
  if (assistant?.role !== 'assistant' || !assistant.tool_calls) return;
  const answered = new Set(history.slice(index + 1).flatMap((message) => message.role === 'tool' ? [message.tool_call_id] : []));
  for (const call of assistant.tool_calls) if (!answered.has(call.id)) history.push({ role: 'tool', tool_call_id: call.id, content: INTERRUPTED });
}

export class LocalAgents {
  private readonly agents = new Map<string, Agent>();
  private context?: Promise<number | undefined>;
  private serverModel?: Promise<string | undefined>;
  private readonly defaultModel: string | undefined;
  private readonly reportsDir: string;
  private readonly version: string;

  constructor(
    private readonly baseDir: string,
    private readonly client: ModelClient,
    options: LocalAgentsOptions = {},
  ) {
    this.defaultModel = options.defaultModel;
    this.reportsDir = options.reportsDir ?? defaultReportsDir();
    this.version = options.version ?? 'dev';
  }

  async spawn(spec: SpawnSpec) {
    const cwd = path.resolve(this.baseDir, spec.cwd ?? '.');
    if (!(await stat(cwd).then((entry) => entry.isDirectory(), () => false))) throw new Error(`cwd not found: ${cwd}`);
    const agent: Agent = {
      id: randomUUID().slice(0, 8), name: spec.name, cwd, model: spec.model ?? this.defaultModel, effort: spec.effort?.trim().toLowerCase() || undefined,
      sandbox: spec.sandbox ?? 'read-only', history: [], queued: [], turn: newTurn(1, spec.prompt), turns: [], messages: [],
      usage: { promptTokens: 0, completionTokens: 0, contextTokens: 0 }, waiters: new Set(),
    };
    this.agents.set(agent.id, agent);
    this.startTurn(agent, spec.prompt, agent.turn);
    return this.describe(agent);
  }

  async send(id: string, message: string, activeOnly = false) {
    const agent = this.getAgent(id);
    if (agent.closed) throw new Error('This worker is closed. Start a new one.');
    const current = agent.turn;
    if (current.status === 'stopping') {
      if (activeOnly) return { ...this.describe(agent), delivery: 'not_active' };
      throw new Error('The worker is stopping this turn. Wait for it to finish, then send the message again.');
    }
    if (active(current)) {
      agent.queued.push(message);
      return { ...this.describe(agent), delivery: 'steered' };
    }
    if (activeOnly) return { ...this.describe(agent), delivery: 'not_active' };
    this.startTurn(agent, message, newTurn(current.number + 1, message));
    return { ...this.describe(agent), delivery: 'new_turn' };
  }

  stop(id: string) {
    const agent = this.getAgent(id);
    if (!agent.closed && agent.turn.status === 'running') {
      agent.turn.status = 'stopping';
      agent.turn.abort.abort();
    }
    return this.describe(agent);
  }

  list() {
    return Array.from(this.agents.values(), (agent) => this.describe(agent));
  }

  stream(id: string) {
    const agent = this.getAgent(id);
    return { ...this.describe(agent), ...agent.turn.stream.snapshot() };
  }

  async models() {
    const models = await this.client.models();
    return { default: this.defaultModel ?? models[0]?.id, models };
  }

  async usage(): Promise<string> {
    const context = await this.contextSize();
    const lines = [`Context per worker: ${context ? `${context} tokens` : 'unknown'}`];
    for (const agent of this.agents.values()) {
      const { promptTokens, completionTokens, contextTokens } = agent.usage;
      const fill = context ? ` (${Math.round((contextTokens / context) * 100)}% of context)` : '';
      const totals = summarize(agent.turns);
      lines.push(`${agent.name ?? agent.id} [${agent.id}]: ${promptTokens} prompt + ${completionTokens} generated tokens; last request ${contextTokens} tokens${fill}`);
      lines.push(`  ${agent.turns.length} turns, ${totals.wall_seconds}s, ${totals.model_calls} model calls, ${totals.tool_calls} tool calls (${totals.rejected_tool_calls} rejected, ${totals.failed_tool_calls} failed), ${totals.tokens_per_second ?? '?'} tok/s`);
    }
    if (this.agents.size === 0) lines.push('No workers in this session.');
    return lines.join('\n');
  }

  async wait(id: string, cursor: number, timeoutMs: number | undefined, options: { signal?: AbortSignal; interruptOnCancel?: boolean; untilComplete?: boolean } = {}) {
    const agent = this.getAgent(id);
    const current = agent.turn;
    const { signal, interruptOnCancel, untilComplete } = options;
    if (cursor > agent.messages.length) throw new Error('cursor is ahead of this agent’s messages');
    if ((untilComplete || cursor === agent.messages.length) && active(current) && !agent.closed && timeoutMs !== 0 && !signal?.aborted) {
      const waiters = untilComplete ? current.waiters : agent.waiters;
      await new Promise<void>((resolve) => {
        const finish = () => {
          clearTimeout(timer);
          waiters.delete(finish);
          signal?.removeEventListener('abort', finish);
          resolve();
        };
        const timer = timeoutMs === undefined ? undefined : setTimeout(finish, timeoutMs);
        waiters.add(finish);
        signal?.addEventListener('abort', finish, { once: true });
      });
    }
    if (signal?.aborted && interruptOnCancel && current === agent.turn) this.stop(id);
    const messages = agent.messages.slice(cursor, cursor + 20).filter((message) => !untilComplete || message.turn <= current.number);
    const next_cursor = cursor + messages.length;
    const next = agent.messages[next_cursor];
    return { ...this.describe(agent, untilComplete ? current : agent.turn), messages, next_cursor, has_more: !!next && (!untilComplete || next.turn <= current.number) };
  }

  release(id: string) {
    const agent = this.getAgent(id);
    if (agent.closed) return this.describe(agent);
    agent.closed = true;
    agent.turn.abort.abort();
    this.finish(agent, agent.turn);
    return this.describe(agent);
  }

  close(): void {
    for (const agent of this.agents.values()) if (!agent.closed) this.release(agent.id);
  }

  private describe(agent: Agent, current = agent.turn) {
    return {
      agent_id: agent.id,
      name: agent.name,
      cwd: agent.cwd,
      model: agent.model,
      effort: agent.effort,
      sandbox: agent.sandbox,
      turn: current.number,
      status: agent.closed ? 'closed' : current.status,
      error: agent.closed ? undefined : current.error,
      stats: summarize([current.stats]),
      reports: current.reports.length ? [...current.reports] : undefined,
    };
  }

  private getAgent(id: string): Agent {
    const agent = this.agents.get(id);
    if (!agent) throw new Error(`Unknown local agent: ${id}`);
    return agent;
  }

  private contextSize(): Promise<number | undefined> {
    return this.context ??= this.modelFor().then((model) => this.client.contextSize(model));
  }

  // A proxy such as llama-swap routes by the request's model, so name one even when none was configured.
  private async modelFor(agent?: Agent): Promise<string | undefined> {
    const chosen = agent?.model ?? this.defaultModel;
    if (chosen) return chosen;
    this.serverModel ??= this.client.models().then((models) => models[0]?.id, () => undefined);
    return this.serverModel;
  }

  private startTurn(agent: Agent, message: string, turn: Turn): void {
    agent.turn = turn;
    agent.turns.push(turn.stats);
    agent.history.push({ role: 'user', content: message });
    void this.runTurn(agent, turn);
  }

  private post(agent: Agent, turn: Turn, phase: Message['phase'], text: string): void {
    agent.messages.push({ turn: turn.number, phase, text });
    for (const waiter of agent.waiters) waiter();
  }

  private finish(agent: Agent, turn: Turn): void {
    for (const waiter of turn.waiters) waiter();
    for (const waiter of agent.waiters) waiter();
  }

  private async runTurn(agent: Agent, turn: Turn): Promise<void> {
    const tools = [...toolDefinitions(agent.sandbox), reportTool];
    const { signal } = turn.abort;
    try {
      for (let step = 0; ; step++) {
        if (step >= MAX_STEPS) throw new Error(`Stopped after ${MAX_STEPS} model calls without a final answer`);
        for (const queued of agent.queued.splice(0)) agent.history.push({ role: 'user', content: queued });
        const messages: ChatMessage[] = [{ role: 'system', content: systemPrompt(agent) }, ...agent.history];
        await this.compact(agent, messages);
        const result = await this.chat(agent, turn, messages, tools, `message-${step}`);
        turn.stats.modelCalls++;
        turn.stats.generatedTokens += result.completionTokens ?? 0;
        turn.stats.generationMs += result.generationMs ?? 0;
        turn.stats.promptMs += result.promptMs ?? 0;
        if (result.promptTokens !== undefined) {
          agent.density = result.promptTokens / chars(messages);
          agent.usage.promptTokens += result.promptTokens;
          agent.usage.completionTokens += result.completionTokens ?? 0;
          agent.usage.contextTokens = result.promptTokens + (result.completionTokens ?? 0);
        }
        const text = result.content.trim();
        agent.history.push({ role: 'assistant', content: result.content || null, ...(result.toolCalls.length && { tool_calls: result.toolCalls }) });
        if (!result.toolCalls.length) {
          if (agent.queued.length) {
            if (text) this.post(agent, turn, 'commentary', text);
            continue;
          }
          this.post(agent, turn, 'final_answer', text || '(The model ended its turn without a reply.)');
          break;
        }
        if (text) this.post(agent, turn, 'commentary', text);
        for (const call of result.toolCalls) {
          signal.throwIfAborted();
          agent.history.push({ role: 'tool', tool_call_id: call.id, content: await this.runTool(agent, turn, call.id, call.function.name, call.function.arguments) });
        }
      }
      turn.status = 'completed';
    } catch (error) {
      closeOpenToolCalls(agent.history);
      if (signal.aborted) turn.status = 'interrupted';
      else {
        turn.status = 'failed';
        turn.error = error instanceof Error ? error.message : String(error);
      }
    }
    turn.stats.endedAt = Date.now();
    this.finish(agent, turn);
  }

  private async runTool(agent: Agent, turn: Turn, id: string, name: string, rawArguments: string): Promise<string> {
    turn.stats.toolCalls++;
    if (name === REPORT_TOOL_NAME) return this.reportFromWorker(agent, turn, id, rawArguments);
    const prepared = prepareCall(agent.sandbox, name, rawArguments);
    if (!prepared.ok) {
      turn.stats.rejectedToolCalls++;
      turn.stream.set(id, { kind: 'tool', title: name, text: prepared.text, status: 'rejected' });
      await this.recordCall(agent, turn, name, rawArguments, { ok: false, text: prepared.text });
      return prepared.text;
    }
    const { activity } = prepared;
    turn.stream.set(id, { ...activity, status: 'running' });
    let result: { ok: boolean; text: string };
    try {
      result = await prepared.run(agent.cwd, turn.abort.signal);
    } catch (error) {
      result = { ok: false, text: error instanceof Error ? error.message : String(error) };
    }
    if (!result.ok) turn.stats.failedToolCalls++;
    const exit = activity.kind === 'commandExecution' ? /\bexit (-?\d+)/.exec(result.text)?.[1] : undefined;
    turn.stream.set(id, {
      ...activity,
      status: exit !== undefined ? `exit ${exit}` : result.ok ? 'completed' : 'failed',
      text: activity.kind !== 'fileChange' ? result.text : result.ok ? activity.text : `${activity.text}\n${result.text}`,
    });
    await this.recordCall(agent, turn, name, rawArguments, result);
    return clip(result.text);
  }

  // Keeps every call with its full result for reports, and files one automatically when a tool keeps failing.
  private async recordCall(agent: Agent, turn: Turn, name: string, rawArguments: string, result: { ok: boolean; text: string }): Promise<void> {
    turn.calls.push({ name, arguments: rawArguments, ok: result.ok, result: result.text, at: new Date().toISOString() });
    const streak = turn.failStreak;
    // A command that ran and exited non-zero is the command's result, not a tool fault.
    const commandExited = name === 'run' && /^exit -?\d+ in /.test(result.text);
    if (result.ok || commandExited) {
      streak.count = 0;
      return;
    }
    streak.count = streak.name === name ? streak.count + 1 : 1;
    streak.name = name;
    if (streak.count < AUTO_REPORT_AFTER || turn.autoReported.has(name)) return;
    turn.autoReported.add(name);
    const title = `${name} failed ${AUTO_REPORT_AFTER} times in a row`;
    await this.fileReport(agent, turn, `auto-${turn.calls.length}`, { filedBy: 'plugin', title, body: `Filed automatically after ${AUTO_REPORT_AFTER} consecutive failures of ${name}. The worker did not describe the problem; see the tool calls below.` });
  }

  private async reportFromWorker(agent: Agent, turn: Turn, id: string, rawArguments: string): Promise<string> {
    let parsed: ReturnType<typeof reportSpec.safeParse>;
    try {
      parsed = reportSpec.safeParse(rawArguments.trim() ? JSON.parse(rawArguments) : {});
    } catch {
      turn.stats.rejectedToolCalls++;
      return `Arguments for ${REPORT_TOOL_NAME} are not valid JSON: ${rawArguments.slice(0, 300)}`;
    }
    if (!parsed.success) {
      turn.stats.rejectedToolCalls++;
      return `Invalid arguments for ${REPORT_TOOL_NAME}: ${parsed.error.message}`;
    }
    const { title, what_happened, expected } = parsed.data;
    const body = expected ? `${what_happened}\n\nExpected: ${expected}` : what_happened;
    const file = await this.fileReport(agent, turn, id, { filedBy: 'worker', title, body });
    return file ? `Report saved to ${file}. Carry on with the task.` : 'The report could not be saved. Carry on with the task.';
  }

  private async fileReport(agent: Agent, turn: Turn, rowId: string, report: { filedBy: 'worker' | 'plugin'; title: string; body: string }): Promise<string | undefined> {
    try {
      const file = await writeReport(this.reportsDir, {
        agentId: agent.id, name: agent.name, cwd: agent.cwd, sandbox: agent.sandbox, model: agent.model, effort: agent.effort,
        turn: turn.number, task: turn.task, version: this.version,
      }, report, turn.calls);
      turn.reports.push(file);
      turn.stream.set(rowId, { kind: 'tool', title: `${REPORT_TOOL_NAME}: ${report.title}`, text: file, status: 'completed' });
      return file;
    } catch (error) {
      turn.stream.set(rowId, { kind: 'tool', title: `${REPORT_TOOL_NAME}: ${report.title}`, text: error instanceof Error ? error.message : String(error), status: 'failed' });
      return undefined;
    }
  }

  // The server's context can be shared with other workers, so a request that fit by our estimate can still overflow it.
  private async chat(agent: Agent, turn: Turn, messages: ChatMessage[], tools: object[], rowId: string) {
    const request = { messages, tools, model: await this.modelFor(agent), effort: agent.effort };
    try {
      return await this.client.chat(request, turn.abort.signal, (delta) => turn.stream.append(rowId, delta));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (turn.abort.signal.aborted || !CONTEXT_EXCEEDED.test(message)) throw error;
      const trimmed = await this.compact(agent, messages, true);
      if (!trimmed) throw new Error(`${message} Nothing older was left to trim; other workers on the same server may be using its shared context.`);
      const results = `${trimmed} older tool result${trimmed === 1 ? '' : 's'}`;
      turn.stream.set(`${rowId}-trim`, { kind: 'tool', title: 'context', text: `The server ran out of context; trimmed ${results} and retried.`, status: 'completed' });
      try {
        return await this.client.chat(request, turn.abort.signal, (delta) => turn.stream.append(`${rowId}-retry`, delta));
      } catch (retryError) {
        const retryMessage = retryError instanceof Error ? retryError.message : String(retryError);
        if (!CONTEXT_EXCEEDED.test(retryMessage)) throw retryError;
        throw new Error(`${retryMessage} It still did not fit after trimming ${results}; other workers on the same server may be using its shared context.`);
      }
    }
  }

  // Shrinks the oldest tool results to a stub once the estimated request nears the server's context size, or, when
  // forced after the server ran out, down to half of it. Returns how many results it shrank.
  private async compact(agent: Agent, messages: ChatMessage[], force = false): Promise<number> {
    const context = await this.contextSize();
    const density = agent.density ?? FALLBACK_TOKENS_PER_CHAR;
    if (!force && (!context || !agent.density)) return 0;
    const estimate = () => chars(messages) * density;
    if (!force && estimate() < context! * 0.75) return 0;
    const results = agent.history.filter((message): message is Extract<ChatMessage, { role: 'tool' }> => message.role === 'tool' && message.content !== ELIDED);
    let trimmed = 0;
    for (const message of results.slice(0, -KEEP_RECENT_TOOL_RESULTS)) {
      message.content = ELIDED;
      trimmed++;
      if (context && estimate() < context * 0.5) break;
    }
    return trimmed;
  }
}
