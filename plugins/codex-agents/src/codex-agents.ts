import { stat } from 'node:fs/promises';
import path from 'node:path';
import * as z from 'zod/v4';
import { CodexAppServer, type CodexConnection, type ConnectCodex } from './codex-app-server.js';
import { accountLimits, formatUsage, threadUsage, type WorkerUsage } from './codex-usage.js';
import { CodexStream, streamEvent } from './codex-stream.js';

const threadResponse = z.object({ thread: z.object({ id: z.string() }), model: z.string() });
const turn = z.object({
  id: z.string(),
  status: z.enum(['inProgress', 'completed', 'interrupted', 'failed']),
  error: z.object({ message: z.string() }).nullish(),
});
const turnResponse = z.object({ turn });
const turnEvent = turnResponse.extend({ threadId: z.string() });
const modelPage = z.object({
  data: z.array(z.object({
    id: z.string(),
    model: z.string(),
    displayName: z.string(),
    description: z.string(),
    isDefault: z.boolean(),
    hidden: z.boolean(),
    supportedReasoningEfforts: z.array(z.object({ reasoningEffort: z.string() })),
  })),
  nextCursor: z.string().nullish(),
});
type CodexModel = z.infer<typeof modelPage>['data'][number];

type Status = 'running' | 'stopping' | 'completed' | 'interrupted' | 'failed';
type Message = { turn: number; phase: string | null; text: string };
type AgentTurn = { number: number; id?: string; status: Status; error?: string; seenItems: Set<string>; stream: CodexStream; waiters: Set<() => void> };
type Agent = {
  id: string;
  name?: string;
  cwd: string;
  model: string;
  effort?: string;
  sandbox: 'read-only' | 'workspace-write';
  connection: CodexConnection;
  connectionError?: string;
  closed?: boolean;
  strayOutput: string[];
  turn: AgentTurn;
  messages: Message[];
  usage?: WorkerUsage['usage'];
  waiters: Set<() => void>;
};

export interface SpawnCodexSpec {
  prompt: string;
  name?: string;
  cwd?: string;
  model?: string;
  effort?: string;
  sandbox?: Agent['sandbox'];
}

const active = (turn: AgentTurn) => turn.status === 'running' || turn.status === 'stopping';
const input = (text: string) => [{ type: 'text', text }];
const newTurn = (number: number): AgentTurn => ({ number, status: 'running', seenItems: new Set(), stream: new CodexStream(), waiters: new Set() });

function describe(agent: Agent, current = agent.turn) {
  return {
    agent_id: agent.id,
    name: agent.name,
    cwd: agent.cwd,
    model: agent.model,
    effort: agent.effort,
    sandbox: agent.sandbox,
    turn: current.number,
    status: agent.closed ? 'closed' : agent.connectionError ? 'failed' : current.status,
    error: agent.closed ? undefined : agent.connectionError ?? current.error,
    stray_output: agent.strayOutput.length ? [...agent.strayOutput] : undefined,
  };
}

const versionOf = ({ model }: CodexModel) => model.match(/\d+(\.\d+)*/)?.[0].split('.').map(Number) ?? [];

function newerFirst(a: CodexModel, b: CodexModel): number {
  const x = versionOf(a);
  const y = versionOf(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const difference = (y[i] ?? 0) - (x[i] ?? 0);
    if (difference) return difference;
  }
  return 0;
}

// Codex accepts any model name when a thread starts and only rejects it once the turn runs.
function resolveModel(models: CodexModel[], requested: string): string {
  const wanted = requested.trim().toLowerCase();
  const exact = models.find(({ id, model }) => id.toLowerCase() === wanted || model.toLowerCase() === wanted);
  if (exact) return exact.model;
  const visible = models.filter(({ hidden }) => !hidden);
  const [latest] = visible.filter(({ model }) => model.toLowerCase().includes(wanted)).sort(newerFirst);
  if (latest) return latest.model;
  throw new Error(`Unknown Codex model "${requested}". Available: ${visible.map(({ model }) => model).join(', ')}`);
}

function checkEffort(models: CodexModel[], model: string, effort: string): void {
  const supported = models.find((entry) => entry.model === model)?.supportedReasoningEfforts.map(({ reasoningEffort }) => reasoningEffort);
  if (supported && !supported.includes(effort)) {
    throw new Error(`Codex model ${model} does not support reasoning effort "${effort}". Supported: ${supported.join(', ')}`);
  }
}

function wake(agent: Agent): void {
  for (const waiter of agent.waiters) waiter();
}

function finishTurn(agent: Agent, turn: AgentTurn): void {
  for (const waiter of turn.waiters) waiter();
  wake(agent);
}

export class CodexAgents {
  private readonly agents = new Map<string, Agent>();
  private readonly strayOutput = new WeakMap<CodexConnection, string[]>();
  private connection?: CodexConnection;
  private closed = false;
  private starting = 0;

  constructor(
    private readonly baseDir: string,
    version: string,
    private readonly connect: ConnectCodex = (events) => new CodexAppServer(baseDir, version, events),
  ) {}

  async spawn(spec: SpawnCodexSpec) {
    const cwd = path.resolve(this.baseDir, spec.cwd ?? '.');
    if (!(await stat(cwd).then((entry) => entry.isDirectory(), () => false))) throw new Error(`cwd not found: ${cwd}`);
    const connection = this.getConnection();
    const sandbox = spec.sandbox ?? 'read-only';
    const effort = spec.effort?.trim().toLowerCase();
    this.starting++;
    let agent: Agent;
    let models: CodexModel[];
    try {
      models = spec.model || effort ? await this.listModels() : [];
      const { thread, model } = threadResponse.parse(await connection.request('thread/start', {
        cwd,
        model: spec.model && resolveModel(models, spec.model),
        sandbox,
        approvalPolicy: 'never',
        ephemeral: true,
        developerInstructions: 'You are a Codex subagent reporting to a parent Claude agent. Treat user messages as messages from that parent. Send important mid-task updates as commentary, and use your final answer to report results or ask the parent for information needed to continue. The parent can send follow-up messages in this same thread.',
      }));
      agent = {
        id: thread.id, name: spec.name, cwd, model, effort, sandbox, connection, strayOutput: this.strayOutput.get(connection) ?? [],
        turn: newTurn(1), messages: [], waiters: new Set(),
      };
      this.agents.set(agent.id, agent);
    } finally {
      this.starting--;
    }
    try {
      if (effort) checkEffort(models, agent.model, effort);
      await this.startTurn(agent, spec.prompt, agent.turn, effort);
      return describe(agent);
    } catch (error) {
      this.agents.delete(agent.id);
      void connection.request('thread/unsubscribe', { threadId: agent.id }).catch(() => {});
      throw error;
    }
  }

  async send(id: string, message: string, activeOnly = false) {
    const agent = this.getAgent(id);
    if (agent.closed) throw new Error('This Codex worker is closed. Start a new one.');
    if (agent.connectionError) throw new Error(agent.connectionError);
    const current = agent.turn;
    if (current.status === 'stopping') {
      if (activeOnly) return { ...describe(agent), delivery: 'not_active' };
      throw new Error('Codex is stopping this turn. Wait for it to finish, then send the message again.');
    }
    if (active(current)) {
      if (!current.id) throw new Error('Codex is starting a turn. Retry once it starts.');
      try {
        await agent.connection.request('turn/steer', { threadId: id, expectedTurnId: current.id, input: input(message) });
        return { ...describe(agent), delivery: 'steered' };
      } catch (error) {
        if (agent.connectionError || active(current) || agent.turn !== current) throw error;
      }
    }
    if (activeOnly) return { ...describe(agent), delivery: 'not_active' };
    await this.startTurn(agent, message, newTurn(current.number + 1));
    return { ...describe(agent), delivery: 'new_turn' };
  }

  async stop(id: string) {
    const agent = this.getAgent(id);
    const current = agent.turn;
    if (agent.closed || agent.connectionError || current.status !== 'running') return describe(agent);
    if (!current.id) throw new Error('Codex is starting a turn. Retry once it starts.');
    current.status = 'stopping';
    try {
      await agent.connection.request('turn/interrupt', { threadId: id, turnId: current.id });
    } catch (error) {
      if (current.status === 'stopping') {
        current.status = 'running';
        throw error;
      }
    }
    return describe(agent);
  }

  list() {
    return Array.from(this.agents.values(), (agent) => describe(agent));
  }

  stream(id: string) {
    const agent = this.getAgent(id);
    return { ...describe(agent), ...agent.turn.stream.snapshot() };
  }

  async models() {
    return (await this.listModels()).filter(({ hidden }) => !hidden).map((model) => ({
      model: model.model,
      name: model.displayName,
      description: model.description,
      default: model.isDefault,
      reasoning_efforts: model.supportedReasoningEfforts.map(({ reasoningEffort }) => reasoningEffort),
    }));
  }

  async usage(): Promise<string> {
    let account: z.infer<typeof accountLimits> | string;
    try {
      account = accountLimits.parse(await this.getConnection().request('account/rateLimits/read', {}));
    } catch (error) {
      account = error instanceof z.ZodError ? 'unexpected rate-limit response' : error instanceof Error ? error.message : String(error);
    }
    return formatUsage(account, Array.from(this.agents.values(), ({ id, name, usage }) => ({ id, name, usage })));
  }

  async wait(id: string, cursor: number, timeoutMs: number | undefined, options: { signal?: AbortSignal; interruptOnCancel?: boolean; untilComplete?: boolean } = {}) {
    const agent = this.getAgent(id);
    const current = agent.turn;
    const { signal, interruptOnCancel, untilComplete } = options;
    if (cursor > agent.messages.length) throw new Error('cursor is ahead of this agent’s messages');
    if ((untilComplete || cursor === agent.messages.length) && active(current) && !agent.closed && !agent.connectionError && timeoutMs !== 0 && !signal?.aborted) {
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
    if (signal?.aborted && interruptOnCancel && current === agent.turn) await this.stop(id);
    const messages = agent.messages.slice(cursor, cursor + 20).filter((message) => !untilComplete || message.turn <= current.number);
    const next_cursor = cursor + messages.length;
    const next = agent.messages[next_cursor];
    return { ...describe(agent, untilComplete ? current : agent.turn), messages, next_cursor, has_more: !!next && (!untilComplete || next.turn <= current.number) };
  }

  // Codex keeps a thread's processes, and their handles in its cwd, until the thread unloads.
  async release(id: string) {
    const agent = this.getAgent(id);
    if (agent.closed) return describe(agent);
    const { connection, turn: current } = agent;
    agent.closed = true;
    finishTurn(agent, current);
    if (agent.connectionError) return describe(agent);
    const inUse = this.starting > 0 || Array.from(this.agents.values()).some((other) => other.connection === connection && !other.closed && !other.connectionError);
    if (!inUse) {
      connection.close();
      return describe(agent);
    }
    if (current.status === 'running' && current.id) {
      await connection.request('turn/interrupt', { threadId: id, turnId: current.id }).catch(() => {});
    }
    await connection.request('thread/unsubscribe', { threadId: id }).catch(() => {});
    return describe(agent);
  }

  close(): void {
    this.closed = true;
    this.connection?.close();
  }

  private getAgent(id: string): Agent {
    const agent = this.agents.get(id);
    if (!agent) throw new Error(`Unknown Codex agent: ${id}`);
    return agent;
  }

  private async listModels(): Promise<CodexModel[]> {
    const models: CodexModel[] = [];
    let cursor: string | undefined;
    do {
      const page = modelPage.parse(await this.getConnection().request('model/list', { includeHidden: true, cursor }));
      models.push(...page.data);
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    return models;
  }

  private getConnection(): CodexConnection {
    if (this.closed) throw new Error('Codex session closed');
    if (this.connection) return this.connection;
    const stray: string[] = [];
    const connection = this.connect({
      // Non-JSON stdout lines are skipped, not fatal: one would otherwise fail every worker sharing the app-server.
      strayOutput: (line) => {
        stray.push(line.length > 500 ? `${line.slice(0, 500)}…` : line);
        if (stray.length > 5) stray.shift();
      },
      notification: (method, params) => this.onNotification(connection, method, params),
      closed: (error) => {
        if (this.connection === connection) this.connection = undefined;
        for (const agent of this.agents.values()) {
          if (agent.connection !== connection || agent.closed) continue;
          agent.connectionError = error.message;
          finishTurn(agent, agent.turn);
        }
      },
    });
    this.strayOutput.set(connection, stray);
    this.connection = connection;
    return connection;
  }

  // Codex keeps a turn's effort for the thread's later turns.
  private async startTurn(agent: Agent, message: string, current: AgentTurn, effort?: string): Promise<void> {
    agent.turn = current;
    try {
      const result = turnResponse.parse(await agent.connection.request('turn/start', { threadId: agent.id, input: input(message), ...(effort && { effort }) }));
      this.updateTurn(agent, current, result.turn);
    } catch (error) {
      current.status = 'failed';
      current.error = error instanceof Error ? error.message : String(error);
      finishTurn(agent, current);
      throw error;
    }
  }

  private updateTurn(agent: Agent, current: AgentTurn, update: z.infer<typeof turn>): void {
    if (!active(current) || (current.id && current.id !== update.id)) return;
    current.id = update.id;
    if (update.status === 'inProgress') return;
    current.status = update.status;
    current.error = update.error?.message;
    finishTurn(agent, current);
  }

  private onNotification(connection: CodexConnection, method: string, params: unknown): void {
    const streamed = streamEvent(method, params);
    if (streamed) {
      const agent = this.agents.get(streamed.threadId);
      if (agent?.connection !== connection || !active(agent.turn) || agent.turn.id !== streamed.turnId) return;
      agent.turn.stream.update(streamed);
      if (method === 'item/completed' && 'item' in streamed && streamed.item.type === 'agentMessage') {
        const { item } = streamed;
        if (agent.turn.seenItems.has(item.id)) return;
        agent.turn.seenItems.add(item.id);
        agent.messages.push({ turn: agent.turn.number, phase: item.phase ?? null, text: item.text });
        wake(agent);
      }
      return;
    }
    if (method === 'thread/tokenUsage/updated') {
      const event = threadUsage.safeParse(params);
      if (!event.success) return;
      const agent = this.agents.get(event.data.threadId);
      if (agent?.connection === connection) agent.usage = event.data.tokenUsage.total;
    }
    if (method === 'turn/started' || method === 'turn/completed') {
      const event = turnEvent.safeParse(params);
      if (!event.success) return;
      const agent = this.agents.get(event.data.threadId);
      if (agent?.connection === connection) this.updateTurn(agent, agent.turn, event.data.turn);
    }
  }
}
