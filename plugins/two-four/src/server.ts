import { McpServer } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import * as z from 'zod/v4';
import { readCi } from './ci.js';
import { formatResult, runBatch } from './edit.js';
import { runCommand } from './run.js';
import { runSearch } from './search.js';
import { CI_DESCRIPTION, ciSpec, EDIT_DESCRIPTION, editSpec, RUN_DESCRIPTION, runSpec, SEARCH_DESCRIPTION, searchSpec } from './specs.js';
import { readUsage } from './usage.js';

const USAGE_DESCRIPTION = `Show this Claude account's plan usage: session (5-hour) and weekly limit percentages with reset times, plus extra-usage spend. Same data as Claude Code's /usage, read with the CLI's own login.`;

const baseDir = process.env.CLAUDE_PROJECT_DIR ?? process.cwd();

const handle = serveStdio(() => {
  const server = new McpServer({ name: 'two-four', version: '0.4.2' });
  server.registerTool(
    'edit',
    {
      description: EDIT_DESCRIPTION,
      inputSchema: editSpec,
    },
    async ({ edits }) => {
      const result = await runBatch(edits, baseDir);
      return { content: [{ type: 'text', text: formatResult(result, edits.length) }], isError: !result.ok };
    },
  );
  server.registerTool('search', { description: SEARCH_DESCRIPTION, inputSchema: searchSpec, annotations: { readOnlyHint: true } }, async (spec) => {
    const result = await runSearch(spec, baseDir);
    return { content: [{ type: 'text', text: result.text }], isError: !result.ok };
  });
  server.registerTool('run', { description: RUN_DESCRIPTION, inputSchema: runSpec }, async (spec, ctx) => {
    const progressToken = ctx.mcpReq._meta?.progressToken;
    const result = await runCommand(spec, baseDir, {
      signal: ctx.mcpReq.signal,
      // Keeps Claude Code's idle timeout from aborting quiet long runs, including backgrounded ones.
      onProgress:
        progressToken === undefined
          ? undefined
          : (progress, message) => void ctx.mcpReq.notify({ method: 'notifications/progress', params: { progressToken, progress, message } }).catch(() => {}),
    });
    return { content: [{ type: 'text', text: result.text }], isError: !result.ok };
  });
  server.registerTool('ci', { description: CI_DESCRIPTION, inputSchema: ciSpec, annotations: { readOnlyHint: true } }, async (spec) => {
    const result = await readCi(spec, baseDir);
    return { content: [{ type: 'text', text: result.text }], isError: !result.ok };
  });
  server.registerTool('usage', { description: USAGE_DESCRIPTION, inputSchema: z.object({}), annotations: { readOnlyHint: true } }, async () => {
    const result = await readUsage();
    return { content: [{ type: 'text', text: result.text }], isError: !result.ok };
  });
  return server;
});

process.on('SIGINT', () => void handle.close());
