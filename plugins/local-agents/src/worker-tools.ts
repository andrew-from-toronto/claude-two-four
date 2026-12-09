import { promises as fs } from 'node:fs';
import path from 'node:path';
import * as z from 'zod/v4';
import { readCi } from '../../two-four/src/ci.js';
import { formatResult, runBatch } from '../../two-four/src/edit.js';
import { runCommand } from '../../two-four/src/run.js';
import { resolveFiles, runSearch } from '../../two-four/src/search.js';
import { CI_DESCRIPTION, ciSpec, EDIT_DESCRIPTION, editSpec, RUN_DESCRIPTION, runSpec, SEARCH_DESCRIPTION, searchSpec } from '../../two-four/src/specs.js';
import type { Row } from './live-stream.js';

export type Mode = 'read-only' | 'workspace-write';
type Result = { ok: boolean; text: string };

interface WorkerTool {
  description: string;
  schema: z.ZodType;
  write: boolean;
  run(args: never, cwd: string, signal: AbortSignal): Promise<Result>;
  activity(args: never): Pick<Row, 'kind' | 'title' | 'text'>;
}

const READ_LIMIT = 400;
const MAX_LINE = 500;
const GLOB_LIMIT = 500;

const READ_DESCRIPTION = `Read a text file with line numbers ("  12\\t...").

Returns up to ${READ_LIMIT} lines by default; use offset (1-based first line) and limit to page through larger files. Lines over ${MAX_LINE} characters are clipped. Relative paths resolve against the project directory.`;

const readSpec = z.object({
  file_path: z.string().min(1).describe('Absolute path, or relative to the project directory'),
  offset: z.number().int().min(1).optional().describe('First line to read, from 1'),
  limit: z.number().int().min(1).max(5000).optional().describe(`Lines to read (default ${READ_LIMIT})`),
});

const GLOB_DESCRIPTION = `List files matching globs (e.g. "src/**/*.ts"), files or directories, relative to the project directory. Directories in a git repo honour .gitignore. Returns up to ${GLOB_LIMIT} paths.`;

const globSpec = z.object({ patterns: z.array(z.string().min(1)).min(1).describe('Globs, files or directories') });

async function readFile({ file_path, offset = 1, limit = READ_LIMIT }: z.infer<typeof readSpec>, cwd: string): Promise<Result> {
  const file = path.resolve(cwd, file_path);
  let data: Buffer;
  try {
    data = await fs.readFile(file);
  } catch (error) {
    return { ok: false, text: error instanceof Error ? error.message : String(error) };
  }
  if (data.subarray(0, 8192).includes(0)) return { ok: false, text: `${file} looks binary` };
  const lines = data.toString('utf8').split(/\r?\n/);
  if (lines.length > 1 && lines.at(-1) === '') lines.pop();
  const slice = lines.slice(offset - 1, offset - 1 + limit);
  const width = String(offset + slice.length).length;
  const body = slice.map((line, i) => `${String(offset + i).padStart(width)}\t${line.length > MAX_LINE ? `${line.slice(0, MAX_LINE)}...` : line}`).join('\n');
  const last = offset + slice.length - 1;
  const footer = last < lines.length ? `\n(lines ${offset}-${last} of ${lines.length}; use offset ${last + 1} to read more)` : '';
  return { ok: true, text: `${body || '(no lines in range)'}${footer}` };
}

async function globFiles({ patterns }: z.infer<typeof globSpec>, cwd: string): Promise<Result> {
  const { files, missing } = await resolveFiles(patterns, cwd);
  const shown = files.slice(0, GLOB_LIMIT).map((file) => path.relative(cwd, file) || file);
  const notes = [
    ...(files.length > GLOB_LIMIT ? [`(${files.length - GLOB_LIMIT} more not shown)`] : []),
    ...missing.map((entry) => `not found: ${entry}`),
  ];
  return { ok: files.length > 0, text: [...shown, ...notes].join('\n') || 'No files matched' };
}

async function realOrNearest(target: string): Promise<string> {
  const rest: string[] = [];
  let current = target;
  for (;;) {
    try {
      return path.join(await fs.realpath(current), ...rest.reverse());
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return target;
      rest.push(path.basename(current));
      current = parent;
    }
  }
}

/** Paths that leave cwd, following symlinks and junctions as the edit tool's writes do. */
export async function outsideDir(files: string[], cwd: string): Promise<string[]> {
  const root = await realOrNearest(path.resolve(cwd));
  const outside: string[] = [];
  for (const file of files) {
    const relative = path.relative(root, await realOrNearest(path.resolve(cwd, file)));
    if (relative.startsWith('..') || path.isAbsolute(relative)) outside.push(file);
  }
  return outside;
}

const tools: Record<string, WorkerTool> = {
  read: {
    description: READ_DESCRIPTION, schema: readSpec, write: false,
    run: (args: z.infer<typeof readSpec>, cwd) => readFile(args, cwd),
    activity: ({ file_path }: z.infer<typeof readSpec>) => ({ kind: 'tool', title: `read ${file_path}`, text: '' }),
  },
  glob: {
    description: GLOB_DESCRIPTION, schema: globSpec, write: false,
    run: (args: z.infer<typeof globSpec>, cwd) => globFiles(args, cwd),
    activity: ({ patterns }: z.infer<typeof globSpec>) => ({ kind: 'tool', title: `glob ${patterns.join(' ')}`, text: '' }),
  },
  search: {
    description: SEARCH_DESCRIPTION, schema: searchSpec, write: false,
    run: (args: z.infer<typeof searchSpec>, cwd) => runSearch(args, cwd),
    activity: ({ patterns }: z.infer<typeof searchSpec>) => ({ kind: 'tool', title: `search ${patterns.join(' | ')}`, text: '' }),
  },
  ci: {
    description: CI_DESCRIPTION, schema: ciSpec, write: false,
    run: (args: z.infer<typeof ciSpec>, cwd) => readCi(args, cwd),
    activity: ({ target }: z.infer<typeof ciSpec>) => ({ kind: 'tool', title: `ci ${target}`, text: '' }),
  },
  edit: {
    description: `${EDIT_DESCRIPTION}\n\nOnly files inside the project directory can be changed.`, schema: editSpec, write: true,
    async run({ edits }: z.infer<typeof editSpec>, cwd) {
      const outside = await outsideDir(edits.map(({ file_path }) => file_path), cwd);
      if (outside.length) return { ok: false, text: `Refused: these paths are outside the project directory ${cwd}, and nothing was written:\n${outside.join('\n')}` };
      const result = await runBatch(edits, cwd);
      return { ok: result.ok, text: formatResult(result, edits.length) };
    },
    activity: ({ edits }: z.infer<typeof editSpec>) => ({ kind: 'fileChange', text: [...new Set(edits.map(({ file_path }) => file_path))].join('\n') }),
  },
  run: {
    description: RUN_DESCRIPTION, schema: runSpec, write: true,
    run: (args: z.infer<typeof runSpec>, cwd, signal) => runCommand(args, cwd, { signal }),
    activity: ({ command }: z.infer<typeof runSpec>) => ({ kind: 'commandExecution', title: command, text: '' }),
  },
};

const available = (mode: Mode) => Object.entries(tools).filter(([, tool]) => mode === 'workspace-write' || !tool.write);

export function toolDefinitions(mode: Mode): object[] {
  return available(mode).map(([name, tool]) => {
    const { $schema: _, ...parameters } = z.toJSONSchema(tool.schema) as Record<string, unknown>;
    return { type: 'function', function: { name, description: tool.description, parameters } };
  });
}

export type Prepared = { ok: true; activity: Pick<Row, 'kind' | 'title' | 'text'>; run(cwd: string, signal: AbortSignal): Promise<Result> } | { ok: false; text: string };

/** Validates a model's tool call; the error text goes back to the model so it can retry. */
export function prepareCall(mode: Mode, name: string, rawArguments: string): Prepared {
  const tool = available(mode).find(([entry]) => entry === name)?.[1];
  if (!tool) {
    const reason = tools[name] ? `${name} is not available in ${mode} mode` : `Unknown tool ${name}`;
    return { ok: false, text: `${reason}. Available: ${available(mode).map(([entry]) => entry).join(', ')}` };
  }
  let json: unknown;
  try {
    json = rawArguments.trim() ? JSON.parse(rawArguments) : {};
  } catch {
    return { ok: false, text: `Arguments for ${name} are not valid JSON: ${rawArguments.slice(0, 300)}` };
  }
  const parsed = tool.schema.safeParse(json);
  if (!parsed.success) return { ok: false, text: `Invalid arguments for ${name}: ${z.prettifyError(parsed.error)}` };
  const args = parsed.data as never;
  return { ok: true, activity: tool.activity(args), run: (cwd, signal) => tool.run(args, cwd, signal) };
}
