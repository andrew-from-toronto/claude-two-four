# claude-two-four

<a href="https://www.urbandictionary.com/define.php?term=two-four"><img src="docs/two-four.png" alt="two-four: Canadian term referring to a case of beer containing twenty-four bottles"></a>

A Claude Code marketplace with three independently installable plugins. `two-four` provides batch file edits, multi-pattern search, shell commands, GitHub Actions results, and Claude plan usage. `codex-agents` connects Claude to Codex subagents. `local-agents` runs subagents on a local model, such as Qwen on llama-server.

## Install

```
/plugin marketplace add andrew-from-toronto/claude-two-four
```

Install any of the plugins.

```
/plugin install two-four@claude-two-four
/plugin install codex-agents@claude-two-four
/plugin install local-agents@claude-two-four
```

Needs Node 22 or later on the machine.

## Codex Agents

Install the [Codex CLI](https://developers.openai.com/codex/cli), make `codex` available on `PATH`, and sign in before delegating.

In Claude Code, type `@` and select `codex-agents:codex`, then give it a task. The background subagent appears in the terminal's subagent panel and in `/tasks`. Open its transcript and use **Steer Codex** to send instructions directly to the running Codex turn. Click the field or press `Ctrl+X`, then `Tab` to focus it. Use the regular transcript prompt for follow-ups after a turn completes.

The terminal view shows Codex's live replies, recent command output, and file activity. The Claude relay waits once per turn and reports Codex's final result to the parent. The stream display uses Claude Code mods and is scoped to the selected worker.

Run `/codex-usage` to see your current Codex allowance and reset times alongside token totals for each worker in this Claude session. Claude Code `2.1.332` was tested with the transcript control and slash command. Both require Claude Code mods to be enabled.

The parent can also call the MCP tools directly, except `codex_spawn`: the mod refuses it outside the `codex-agents:codex` subagent, so every worker has a relay that notifies the parent when it finishes.

| Tool | What it does |
| --- | --- |
| `codex_spawn` | Starts a Codex worker with its own conversation (relay subagent only). Pass a prompt and optionally a name, working directory, model, reasoning effort, or sandbox. |
| `codex_send` | Steers an active turn or sends a follow-up in the same conversation after the turn ends. |
| `codex_wait` | Reads commentary and answers as they become available, or waits for the final result with `until_complete: true` (unbounded in the `codex-agents:codex` subagent, capped at 60 seconds in the main conversation). Start at cursor `0` and reuse `next_cursor` on later reads. Use `timeout_seconds: 0` to check immediately. |
| `codex_stream` | Reads a snapshot of the current turn's text and activity for the live view. |
| `codex_list` | Shows subagents and their current status. Lines Codex writes that aren't protocol JSON are skipped, and the last five appear as `stray_output`. |
| `codex_stop` | Interrupts the active turn. Send a follow-up once it has stopped to continue the conversation. |
| `codex_close` | Closes a worker you are done with: interrupts any running turn and releases its processes and open files, such as handles in a worktree you want to delete. Once no workers are open, the Codex app-server exits. |
| `codex_models` | Lists the Codex models the account can use. `codex_spawn` checks a requested model against this list and resolves a short name such as `astra` to the latest match, and a requested effort against that model's supported efforts. |
| `codex_usage` | Shows the same allowance and worker token totals as `/codex-usage`. |

Claude can run several workers in parallel and address each by its ID. Workers are scoped to the current plugin session. The MCP tools provide the lifecycle and mailbox, so Claude receives updates through `codex_wait`. Codex defaults to a read-only sandbox and uses its configured model. Pass `sandbox: "workspace-write"` when the task calls for changes. Codex runs under its own sandbox with approval prompts disabled.

## Local Agents

Runs subagents on any OpenAI-compatible chat server with tool calling, such as llama-server. The plugin runs the agent loop itself: it streams the model's replies, runs the tools it calls, and feeds the results back until it answers without a tool call.

Start the server first, for example `llama-server -hf unsloth/Qwen4-35B-A3B-GGUF:UD-IQ4_XS -ngl 99 -c 65536 -fa on`. Settings come from environment variables:

| Variable | Default | Meaning |
| --- | --- | --- |
| `LOCAL_AGENTS_URL` | `http://localhost:8080/v1` | The server's OpenAI-compatible base URL |
| `LOCAL_AGENTS_MODEL` | the server's first listed model | Model name sent with each request. A proxy such as llama-swap starts that model on demand; llama-server serving one model ignores it |
| `LOCAL_AGENTS_CONTEXT` | none | Context size to assume when the server has no llama-server `/props` endpoint |

In Claude Code, type `@` and select `local-agents:local`, then give it a task. It behaves like `codex-agents:codex`: a relay subagent, a live view in the transcript, a **Steer local agent** field, and `/local-usage` for each worker's token totals and context fill. The tools mirror the Codex ones with a `local_` prefix (`local_spawn`, `local_send`, `local_wait`, `local_stream`, `local_list`, `local_stop`, `local_close`, `local_models`, `local_usage`).

- `local_models` lists each model with what the server reports about it: a proxy such as llama-swap adds the `description` from its config (say what each model is for there), the context size and whether it's loaded.
- `effort` on `local_spawn` is sent as `reasoning_effort`; `none` also sets `enable_thinking: false` for Qwen-style templates.
- `sandbox: "read-only"` (default) gives the model `read`, `glob`, `search` and `ci`. `workspace-write` adds `edit`, which refuses paths outside the worker's cwd (following symlinks and junctions), and `run`, a shell that is not confined.
- A message sent during a turn is added before the model's next call.
- Workers are told to use `read`, `glob`, `search` and `edit` for files, and `run` for builds, tests and other programs, falling back to shell commands for files only when those tools can't do the job.
- A failed `edit` shows its error in the live view, not just the file names. The worker is told to copy `old_string` exactly and retry, and if it falls back to a script, to say so in its final answer.
- Workers get a `report_issue` tool for tool failures they can't explain or work around. The plugin also files a report itself when the same tool fails twice in a row in one turn; a `run` command that exits non-zero doesn't count, only a timeout, cancellation or a command that couldn't start. Reports are Markdown files in `%LOCALAPPDATA%\claude-two-four\local-agents\reports` (`~/.local/share/...` elsewhere, or `LOCAL_AGENTS_REPORTS`), with the worker's settings, the turn's task and every tool call of the turn with full arguments and results. `local_wait` lists a turn's reports, and the relay passes their paths on.
- Tool results over 30,000 characters keep their head and tail. When a request nears the server's context size, the oldest tool results, except the latest four, shrink to a stub. If the server still runs out of context (llama-server's slots share one context pool, so other workers count against it), the worker trims older results until its request is under half the context and retries once. Run llama-server with `-np 1` to give one worker at a time the whole context.

The model's tools are two-four's `edit`, `search`, `run` and `ci`, imported from `plugins/two-four/src`, so install two-four's dependencies before building or testing local-agents.

## Two-Four tools

### edit

An `edit` tool that creates and edits any number of files in a single call.

- Entries apply in order, so later edits see earlier ones, including several edits to the same file.
- All or nothing: if any entry fails, no file is written, and every failure comes back with its reason (plus the closest-matching lines when the search text isn't found).
- Search text must match exactly once unless `replace_all` is set. Curly vs straight quotes, dash variants, non-breaking spaces and CRLF vs LF count as equal when matching, and replacements keep the file's line endings.
- Omitting `old_string` creates a file (and its folders); it never overwrites an existing one.
- Writes go through symlinks and junctions to their targets instead of replacing the link.

### search

A `search` tool that runs several regex patterns over many files in one call.

- Paths can be files, directories or globs; directories in a git repo honour `.gitignore`.
- Results are grouped by pattern, then file, with line numbers and optional context.
- A leading `(?i)`, `(?m)` or `(?s)` is accepted as a flag, since JavaScript regex rejects it.
- Files that can't match are never split into lines, and reads run 64 at a time.

### run

`run` runs a command (pwsh or bash), saves the full interleaved output to a file under the temp folder, and returns the exit code plus a digest: the whole output if short, otherwise matching lines and the tail.

- The `dotnet-test` preset returns failed tests with their messages and first user-code stack frames, compiler errors, and run summaries, for both VSTest and Microsoft.Testing.Platform.
- A timeout or cancelling the call kills the whole process tree.
- While it runs, it sends progress every 30 seconds so Claude Code's idle timeout doesn't abort quiet long commands.

### ci

`ci` reads GitHub Actions results through the `gh` CLI.

- Takes a run or job URL, run id, PR (`#123` or URL), commit SHA (short ones are expanded) or branch.
- Shows the newest run per workflow, job counts, and for each failed step its `##[error]` lines and last log lines.
- Job logs are fetched per job and in parallel, then sliced to the failed step.
- `grep` searches the job logs instead (with context lines), and `jobs` picks which jobs by name, passing ones included.
- Completed jobs' logs are cached in the temp folder and their paths returned, so repeat searches skip the download and the files can be searched directly.

### usage

`usage` shows the account's plan usage, the same data as `/usage`.

- Session (5-hour) and weekly limit percentages with reset times, and extra-usage spend.
- Reads Claude Code's login token from `~/.claude/.credentials.json` (or `$CLAUDE_CONFIG_DIR`) and calls the undocumented `api.anthropic.com/api/oauth/usage` endpoint, so it may break if that endpoint changes.

## Develop

Run these commands from `plugins/two-four` or `plugins/codex-agents`.

```
pnpm install
pnpm test
pnpm build
```

Each plugin runs its committed `dist/server.mjs` bundle. Rebuild the affected bundle with each source change.
