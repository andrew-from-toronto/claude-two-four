import { McpServer } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { LocalAgents } from './local-agents.js';
import { registerLocalTools } from './local-tools.js';
import { OpenAiCompatibleClient } from './model-client.js';

const version = '0.2.2';
const baseDir = process.env.CLAUDE_PROJECT_DIR ?? process.cwd();
const url = process.env.LOCAL_AGENTS_URL || 'http://localhost:8080/v1';
const fallbackContext = Number(process.env.LOCAL_AGENTS_CONTEXT) || undefined;
const agents = new LocalAgents(baseDir, new OpenAiCompatibleClient(url, fallbackContext), { defaultModel: process.env.LOCAL_AGENTS_MODEL || undefined, version });

const handle = serveStdio(() => {
  const server = new McpServer({ name: 'local-agents', version });
  registerLocalTools(server, agents);
  return server;
});

process.stdin.once('end', () => agents.close());
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    agents.close();
    void handle.close();
  });
}
