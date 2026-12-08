import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import type { CodexAgents } from './codex-agents.js';

const agentId = z.string().min(1).describe('ID returned by codex_spawn');
const nonempty = z.string().refine((value) => value.trim().length > 0, 'Must contain text');

async function response(action: () => unknown) {
  try {
    return { content: [{ type: 'text' as const, text: JSON.stringify(await action()) }] };
  } catch (error) {
    return { content: [{ type: 'text' as const, text: error instanceof Error ? error.message : String(error) }], isError: true };
  }
}

export function registerCodexTools(server: McpServer, agents: CodexAgents): void {
  server.registerTool('codex_spawn', {
    description: 'Start a Codex worker. Only the codex-agents:codex subagent calls this: from the main conversation, start that subagent with the Agent tool instead, so you are notified when Codex finishes. Returns the worker ID as soon as the first turn starts.',
    inputSchema: z.object({
      prompt: nonempty.describe('Task and context to send to Codex'),
      name: z.string().min(1).optional().describe('Display label for this subagent'),
      cwd: z.string().min(1).optional().describe('Working directory, absolute or relative to the Claude project. Defaults to the project directory.'),
      model: z.string().min(1).optional().describe('Codex model from codex_models, or a short name such as "astra", which picks the latest matching model. Defaults to the configured Codex model.'),
      effort: z.string().min(1).optional().describe('Reasoning effort, one the model lists in codex_models, such as "medium". Kept for follow-up turns. Defaults to Codex’s configured effort.'),
      sandbox: z.enum(['read-only', 'workspace-write']).optional().describe('Defaults to read-only. Choose workspace-write for tasks that need file edits.'),
    }),
  }, (spec) => response(() => agents.spawn(spec)));

  server.registerTool('codex_send', {
    description: 'Send a message to a Codex subagent. Steers a running turn or starts a follow-up in the same conversation after it finishes. Use codex_wait with the last next_cursor to read the reply.',
    inputSchema: z.object({ agent_id: agentId, message: nonempty, active_only: z.boolean().optional().describe('Only steer an active turn. Return not_active if it already ended.') }),
  }, ({ agent_id, message, active_only }) => response(() => agents.send(agent_id, message, active_only)));

  server.registerTool('codex_wait', {
    description: 'Read Codex commentary and replies. Each call blocks you until it returns, so in the main conversation check with timeout_seconds 0 or a short timeout and keep working; to wait for a long task, use the codex-agents:codex subagent, which waits in the background. until_complete waits for the turn to finish and is meant for that subagent. Otherwise returns on unread messages, completion, or timeout. Reuse next_cursor for subsequent reads, including follow-ups. If has_more is true, read the remaining pages.',
    inputSchema: z.object({
      agent_id: agentId,
      cursor: z.number().int().nonnegative().optional().describe('Use 0 on the first read, then the previous next_cursor'),
      timeout_seconds: z.number().int().min(0).max(60).optional().describe('Default 25 seconds. Use 0 to check immediately.'),
      until_complete: z.boolean().optional().describe('Wait for the current turn to finish. With no timeout_seconds this waits until completion or cancellation. For the codex-agents:codex subagent; main-conversation waits are capped at 60 seconds.'),
      interrupt_on_cancel: z.boolean().optional().describe('Interrupt the current Codex turn if Claude Code cancels this wait. Defaults to false.'),
    }),
  }, ({ agent_id, cursor = 0, timeout_seconds, interrupt_on_cancel, until_complete }, ctx) => response(async () => {
    const timeout = timeout_seconds ?? (until_complete ? undefined : 25);
    const progressToken = ctx.mcpReq._meta?.progressToken;
    let progress = 0;
    const heartbeat = until_complete && progressToken !== undefined ? setInterval(() => {
      void ctx.mcpReq.notify({ method: 'notifications/progress', params: { progressToken, progress: ++progress, message: 'Codex is working' } }).catch(() => {});
    }, 15_000) : undefined;
    try {
      return await agents.wait(agent_id, cursor, timeout === undefined ? undefined : timeout * 1_000, {
        signal: ctx.mcpReq.signal, interruptOnCancel: interrupt_on_cancel, untilComplete: until_complete,
      });
    } finally {
      clearInterval(heartbeat);
    }
  }));

  server.registerTool('codex_stream', {
    description: 'Read a snapshot of the current Codex turn for live display. Includes in-progress text, commands, and file activity. Use codex_wait to read replies.',
    inputSchema: z.object({ agent_id: agentId }),
    annotations: { readOnlyHint: true },
  }, ({ agent_id }) => response(() => agents.stream(agent_id)));

  server.registerTool('codex_list', {
    description: 'List the Codex subagents started in this Claude session and their current turn status.',
    inputSchema: z.object({}),
  }, () => response(() => agents.list()));

  server.registerTool('codex_models', {
    description: 'List the Codex models this account can use, with the default and each model’s reasoning efforts.',
    inputSchema: z.object({}),
    annotations: { readOnlyHint: true },
  }, () => response(() => agents.models()));

  server.registerTool('codex_usage', {
    description: 'Show current Codex allowance and reset times, plus token totals for Codex workers started in this Claude session.',
    inputSchema: z.object({}),
  }, async () => ({ content: [{ type: 'text', text: await agents.usage() }] }));

  server.registerTool('codex_close', {
    description: 'Close a Codex worker when you are done with it, such as before removing its working directory. Interrupts any running turn and releases its processes and open files; once no workers are open, the Codex app-server exits. A closed worker cannot take follow-ups.',
    inputSchema: z.object({ agent_id: agentId }),
  }, ({ agent_id }) => response(() => agents.release(agent_id)));

  server.registerTool('codex_stop', {
    description: 'Interrupt a running Codex subagent turn. Read its status with codex_wait. A stopped subagent can receive a follow-up with codex_send after interruption completes.',
    inputSchema: z.object({ agent_id: agentId }),
  }, ({ agent_id }) => response(() => agents.stop(agent_id)));
}
