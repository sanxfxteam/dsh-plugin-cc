---
name: dsh-delegate-runtime
description: Internal contract for calling the dsh bridge from commands and the dsh-delegate agent — subcommands, flags, environment, and failure handling. Read before composing any dsh-bridge.mjs invocation.
---

# dsh bridge runtime contract

Every DeepSeek Harness interaction goes through one script:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/dsh-bridge.mjs" <subcommand> [flags] [text]
```

stdout is the user-facing result; render it verbatim. A nonzero exit means the run failed and stderr carries the reason.

## Subcommands

| Subcommand | Purpose | Key flags |
|---|---|---|
| `check` | readiness probe | `--json` |
| `setup` | install the pinned npm CLI (or `--harness <built-checkout>`) and create/verify the multi-turn `cc` profile | `--harness <path>`, `--mode`, `--json` |
| `review` | read-only code review | `--base <ref>`, `--scope`, `--model`, `--effort`, `--mode`, `--background` |
| `critique` | structured adversarial critique | same as review |
| `run` | task execution | `--write`, `--session`, `--resume`, `--fresh`, `--model`, `--effort`, `--mode`, `--background`, `--prompt-file` |
| `run-resume-candidate` | is a resumable dsh session available? | `--json` |
| `import` | weak-import this conversation into a resumable session | `--source <jsonl>` |
| `runs` | list runs / one run's status | `[run-id]`, `--all` |
| `show` | stored result of a finished run | `[run-id]` |
| `tail` | read a run's dsh log, live or finished: last tool calls, latest thinking, final answer | `[run-id]`, `--lines N`, `--follow`, `--reasoning`, `--no-reasoning`, `--json` |
| `stop` | kill a run's process tree / the broker | `[run-id]`, `--broker` |

## Facts that shape correct usage

- Sandbox: default runs are read-only; `--write` grants workspace-write. There is no mid-run approval — permissions are decided before launch.
- In this copy `--write` is **file edits only, no shell**, on every platform (it differs from upstream on purpose): dsh creates and edits files inside the workspace with its file tools; the PowerShell, bash, workflow and Code Mode tools are off. The caller runs builds, tests and git, and reviews the diff. Write runs are one-shot: `--write` with `--session`, `--resume` or `import` is refused. They are on by default; `DSH_CC_NO_WRITE=1` refuses them. A write run is refused when the bridge state folder is in the temp folder or the workspace (the session hook sets `DSH_CC_PLUGIN_DATA`). A write run that changes `.git/hooks`, `.git/config` or `.claude/` exits 1 and names the files.
- Every prompt sent to dsh ends with: "If details are missing, stop and list your questions, each with 2-4 options and the recommended one first marked (Recommended); do not guess." dsh's `ask_user_question` tool cannot reach the user through the bridge (the SDK JSON-RPC protocol carries no server-to-client requests). When the result is a list of questions, the calling Claude asks the user with AskUserQuestion and never answers on the user's behalf, then sends the answers back: `run --resume "<answers>"` after a read-only session run, or a fresh `run --write "<task + answers>"` after a write run.
- Fresh runs are one-shot headless dsh sessions and are NOT resumable. Only `--session`, `--resume`, and `import` (broker paths) record resumable session ids.
- `--model`/`--effort` work on one-shot runs; a `--resume` keeps the broker's startup model. Plugin defaults when omitted: model `deepseek-v4-flash`, effort `max` (one-shot and broker alike). Only Flash models run: never pass `--model deepseek-v4-pro` or any other non-Flash id, the bridge refuses it.
- Agent mode defaults to `standard` (full toolset from request #1, no overlay). `--mode minimal` locks bash + str_replace_editor for the whole run (a write run: glob, grep, read, edit, write); `--mode anchored-standard` shows that pair until this session records a tool call or assistant reply, then restores the full catalog. `DSH_CC_MODE` and the persisted `/dsh:setup --mode` default sit between flag and built-in. A live broker keeps its startup mode — a `--session` run resolving a different mode errors and names `/dsh:stop --broker`.
- `--background` returns immediately with a run id; the actual work continues in a detached worker. Poll `runs <id>`, fetch `show <id>`.
- `tail <id>` shows what a run is doing from dsh's own session log (read-only; it never touches the run). `tail <run-id> --follow --no-reasoning` prints new tool calls and text every 2 s and exits by itself when the run ends: start it as a separate `run_in_background` Bash call right after a background run starts, with a description naming the run (`dsh <run-id> log`), so the user can watch it in `/tasks`. Never run `--follow` in the foreground. A `matched by start time only` session line means the link is a guess: say so.
- `stop` kills processes; a mid-turn broker stop discards all in-memory dsh sessions for the workspace.
- Environment: `DSH_BINARY` overrides the dsh executable; `DSH_CC_SESSION_ID`/`DSH_CC_TRANSCRIPT_PATH` are exported by the SessionStart hook — never set them manually.

## Failure handling

- "dsh CLI is not installed" → point the user at `/dsh:setup` (or `/dsh:check` for the readiness report).
- "cc profile" errors on `--session`/`--resume`/`import` → point at `/dsh:setup`.
- "broker is busy" → one run at a time per workspace; wait or `stop --broker`.
- Structured critique that reports "unstructured output" still contains the raw review text; show it.
