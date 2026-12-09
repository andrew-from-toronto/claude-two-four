import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { outsideDir, prepareCall, toolDefinitions } from '../src/worker-tools.js';

let dir: string;
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'worker-tools-'));
});
afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

async function run(name: string, args: object) {
  const prepared = prepareCall('workspace-write', name, JSON.stringify(args));
  if (!prepared.ok) throw new Error(prepared.text);
  return prepared.run(dir, new AbortController().signal);
}

it('describes tools as JSON schema built from the shared two-four specs', () => {
  const edit = toolDefinitions('workspace-write').find((tool) => (tool as { function: { name: string } }).function.name === 'edit') as {
    function: { description: string; parameters: Record<string, unknown> };
  };
  expect(edit.function.description).toMatch(/^Create and edit files/);
  expect(edit.function.parameters).toMatchObject({ type: 'object', required: ['edits'], properties: { edits: { type: 'array', minItems: 1 } } });
  expect(edit.function.parameters).not.toHaveProperty('$schema');
});

it('reads pages of a file with line numbers', async () => {
  await fs.writeFile(path.join(dir, 'f.txt'), Array.from({ length: 12 }, (_, i) => `line ${i + 1}`).join('\r\n'));
  expect(await run('read', { file_path: 'f.txt', offset: 9, limit: 2 })).toEqual({
    ok: true, text: ' 9\tline 9\n10\tline 10\n(lines 9-10 of 12; use offset 11 to read more)',
  });
  await fs.writeFile(path.join(dir, 'b.bin'), Buffer.from([1, 0, 2]));
  expect(await run('read', { file_path: 'b.bin' })).toMatchObject({ ok: false, text: expect.stringMatching(/looks binary/) });
  expect(await run('read', { file_path: 'missing.txt' })).toMatchObject({ ok: false });
});

it('globs files relative to cwd and notes missing paths', async () => {
  await fs.mkdir(path.join(dir, 'src'));
  await fs.writeFile(path.join(dir, 'src', 'a.ts'), '');
  await fs.writeFile(path.join(dir, 'src', 'b.js'), '');
  const result = await run('glob', { patterns: ['src/**/*.ts', 'nope'] });
  expect(result.text.split('\n')).toEqual([path.join('src', 'a.ts'), 'not found: nope']);
});

it('finds paths outside cwd, including through a junction', async () => {
  const elsewhere = await fs.mkdtemp(path.join(os.tmpdir(), 'elsewhere-'));
  try {
    await fs.symlink(elsewhere, path.join(dir, 'link'), 'junction');
    expect(await outsideDir(['ok.txt', 'sub/new/file.txt', '../x.txt', path.join(elsewhere, 'y'), 'link/z.txt'], dir))
      .toEqual(['../x.txt', path.join(elsewhere, 'y'), 'link/z.txt']);
  } finally {
    await fs.rm(elsewhere, { recursive: true, force: true });
  }
});
