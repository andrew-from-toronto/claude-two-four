import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import type { LocalAgents } from './local-agents.js';

const agentId = z.string().min(1).describe('ID returned by local_spawn');
const nonempty = z.string().refine((value) => value.trim().length > 0, 'Must contain text');

async function response(action: () => unknown) {
  try {
    return { content: [{ type: 'text' as const, text: JSON.stringify(await action()) }] };
  } catch (error) {
    return { content: [{ type: 'text' as const, text: error instanceof Error ? error.message : String(error) }], isError: true };
  }
}

export function registerLocalTools(server: McpServer, agents: LocalAgents): void {
  server.registerTool('local_spawn', {
    description: 'Start a worker on the local model. Only the local-agents:local subagent calls this: from the main conversation, start that subagent with the Agent tool instead, so you are notified when the worker finishes. Returns the worker ID as soon as the first turn starts.',
    inputSchema: z.object({
      prompt: nonempty.describe('Task and context to send to the worker'),
      name: z.string().min(1).optional().describe('Display label for this subagent'),
      cwd: z.string().min(1).optional().describe('Working directory, absolute or relative to the Claude project. Defaults to the project directory.'),
      model: z.string().min(1).optional().describe('Model id from local_models, chosen by its description when the server offers several. Defaults to LOCAL_AGENTS_MODEL, else the server\'s first listed model.'),
      effort: z.string().min(1).optional().describe('Reasoning effort sent to the server as reasoning_effort, such as "low" or "high"; "none" turns thinking off. Kept for follow-up turns. Defaults to the model template’s own setting.'),
      sandbox: z.enum(['read-only', 'workspace-write']).optional().describe('Defaults to read-only (read, glob, search, ci). workspace-write adds edit, limited to cwd, and run, an unconfined shell.'),
    }),
  }, (spec) => response(() => agents.spawn(spec)));

  server.registerTool('local_send', {
    description: 'Send a message to a local worker. During a turn it is added before the worker’s next model call; after the turn it starts a follow-up in the same conversation. Use local_wait with the last next_cursor to read the reply.',
    inputSchema: z.object({ agent_id: agentId, message: nonempty, active_only: z.boolean().optional().describe('Only steer an active turn. Return not_active if it already ended.') }),
  }, ({ agent_id, message, active_only }) => response(() => agents.send(agent_id, message, active_only)));

  server.registerTool('local_wait', {
    description: 'Read a local worker’s commentary and replies. Each call blocks you until it returns, so in the main conversation check with timeout_seconds 0 or a short timeout and keep working; to wait for a long task, use the local-agents:local subagent, which waits in the background. until_complete waits for the turn to finish and is meant for that subagent. Otherwise returns on unread messages, completion, or timeout. Reuse next_cursor for subsequent reads, including follow-ups. If has_more is true, read the remaining pages.',
    inputSchema: z.object({
      agent_id: agentId,
      cursor: z.number().int().nonnegative().optional().describe('Use 0 on the first read, then the previous next_cursor'),
      timeout_seconds: z.number().int().min(0).max(60).optional().describe('Default 25 seconds. Use 0 to check immediately.'),
      until_complete: z.boolean().optional().describe('Wait for the current turn to finish. With no timeout_seconds this waits until completion or cancellation. For the local-agents:local subagent; main-conversation waits are capped at 60 seconds.'),
      interrupt_on_cancel: z.boolean().optional().describe('Interrupt the current turn if Claude Code cancels this wait. Defaults to false.'),
    }),
  }, ({ agent_id, cursor = 0, timeout_seconds, interrupt_on_cancel, until_complete }, ctx) => response(async () => {
    const timeout = timeout_seconds ?? (until_complete ? undefined : 25);
    const progressToken = ctx.mcpReq._meta?.progressToken;
    let progress = 0;
    const heartbeat = until_complete && progressToken !== undefined ? setInterval(() => {
      void ctx.mcpReq.notify({ method: 'notifications/progress', params: { progressToken, progress: ++progress, message: 'Local model is working' } }).catch(() => {});
    }, 15_000) : undefined;
    try {
      return await agents.wait(agent_id, cursor, timeout === undefined ? undefined : timeout * 1_000, {
        signal: ctx.mcpReq.signal, interruptOnCancel: interrupt_on_cancel, untilComplete: until_complete,
      });
    } finally {
      clearInterval(heartbeat);
    }
  }));

  server.registerTool('local_stream', {
    description: 'Read a snapshot of the current turn for live display: in-progress text, commands, file changes and other tool calls. Use local_wait to read replies.',
    inputSchema: z.object({ agent_id: agentId }),
    annotations: { readOnlyHint: true },
  }, ({ agent_id }) => response(() => agents.stream(agent_id)));

  server.registerTool('local_list', {
    description: 'List the local workers started in this Claude session and their current turn status.',
    inputSchema: z.object({}),
  }, () => response(() => agents.list()));

  server.registerTool('local_models', {
    description: 'List the models the local server offers, with each one\'s description of when to use it, context size and whether it is loaded (when the server reports them), and the default. Check it before picking a model for local_spawn: switching to a model that is not loaded can take a while.',
    inputSchema: z.object({}),
    annotations: { readOnlyHint: true },
  }, () => response(() => agents.models()));

  server.registerTool('local_usage', {
    description: 'Show the server’s context size per worker and token totals for local workers started in this Claude session.',
    inputSchema: z.object({}),
    annotations: { readOnlyHint: true },
  }, async () => ({ content: [{ type: 'text', text: await agents.usage() }] }));

  server.registerTool('local_close', {
    description: 'Close a local worker when you are done with it. Interrupts any running turn, including its commands. A closed worker cannot take follow-ups.',
    inputSchema: z.object({ agent_id: agentId }),
  }, ({ agent_id }) => response(() => agents.release(agent_id)));

  server.registerTool('local_stop', {
    description: 'Interrupt a running local worker turn, including its current command. Read its status with local_wait. A stopped worker can receive a follow-up with local_send.',
    inputSchema: z.object({ agent_id: agentId }),
  }, ({ agent_id }) => response(() => agents.stop(agent_id)));
}
