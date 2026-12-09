import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as z from 'zod/v4';

export const REPORT_TOOL_NAME = 'report_issue';

export const defaultReportsDir = () =>
  process.env.LOCAL_AGENTS_REPORTS || path.join(process.env.LOCALAPPDATA ?? path.join(os.homedir(), '.local', 'share'), 'claude-two-four', 'local-agents', 'reports');

export const reportSpec = z.object({
  title: z.string().min(1).describe('One line: what went wrong'),
  what_happened: z.string().min(1).describe('What you were trying to do, which tool you called, and what came back that you did not expect'),
  expected: z.string().optional().describe('What you expected to happen instead'),
});

const { $schema: _, ...parameters } = z.toJSONSchema(reportSpec) as Record<string, unknown>;

export const reportTool = {
  type: 'function',
  function: {
    name: REPORT_TOOL_NAME,
    description: 'File a bug report for Claude to investigate when a tool fails in a way you cannot explain, or when you work around a tool. Every tool call of this turn is attached with its full arguments and results, so describe what you saw, not a guessed cause. Returns the report\'s path; carry on with the task afterwards.',
    parameters,
  },
};

export interface CallRecord { name: string; arguments: string; ok: boolean; result: string; at: string }

export interface ReportContext {
  agentId: string;
  name?: string | undefined;
  cwd: string;
  sandbox: string;
  model?: string | undefined;
  effort?: string | undefined;
  turn: number;
  task: string;
  version: string;
}

function fence(text: string, lang = ''): string {
  const longest = Math.max(2, ...Array.from(text.matchAll(/`+/g), (m) => m[0].length));
  const ticks = '`'.repeat(longest + 1);
  return `${ticks}${lang}\n${text}\n${ticks}`;
}

function prettyArguments(raw: string): string {
  try {
    return JSON.stringify(JSON.parse(raw), null, 2);
  } catch {
    return raw;
  }
}

export async function writeReport(dir: string, context: ReportContext, report: { filedBy: 'worker' | 'plugin'; title: string; body: string }, calls: CallRecord[]): Promise<string> {
  await fs.mkdir(dir, { recursive: true });
  const now = new Date();
  const stamp = now.toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  const slug = report.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'report';
  const file = path.join(dir, `${stamp}-${context.agentId}-${slug}.md`);
  const lines = [
    `# ${report.title}`,
    '',
    `Filed by ${report.filedBy === 'worker' ? 'the worker (its own account; verify before trusting it)' : 'the local-agents plugin automatically'} at ${now.toISOString()}.`,
    '',
    '| | |',
    '| --- | --- |',
    `| Worker | ${context.name ? `${context.name} ` : ''}\`${context.agentId}\`, turn ${context.turn} |`,
    `| Directory | \`${context.cwd}\` |`,
    `| Sandbox | ${context.sandbox} |`,
    `| Model | ${context.model ?? 'server default'}${context.effort ? `, effort ${context.effort}` : ''} |`,
    `| Plugin | local-agents ${context.version}, ${process.platform} |`,
    '',
    '## Report',
    '',
    report.body,
    '',
    '## Task for this turn',
    '',
    fence(context.task),
    '',
    `## Tool calls this turn (${calls.length})`,
    '',
  ];
  calls.forEach((call, i) => {
    lines.push(`### ${i + 1}. ${call.name}: ${call.ok ? 'ok' : 'FAILED'} (${call.at})`, '', 'Arguments:', '', fence(prettyArguments(call.arguments), 'json'), '', 'Result:', '', fence(call.result), '');
  });
  await fs.writeFile(file, lines.join('\n'), 'utf8');
  return file;
}
