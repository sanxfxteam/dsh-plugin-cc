---
description: Run a one-shot or resumable task / 执行一次性或可恢复任务
allowed-tools: ["Bash", "AskUserQuestion"]
---

Run a task on DeepSeek Harness:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/dsh-bridge.mjs" run "$ARGUMENTS"
```

Flags (explain to the user when relevant):
- Default: one-shot headless run, **read-only** sandbox. Crash-isolated, not resumable.
- `--write`: file edits only (workspace-write sandbox, **no shell**). dsh creates and edits files inside this repository with its file tools; it has no PowerShell, bash, workflow or code tool, so it cannot build, run tests or use git: you do that after it finishes, and review its diff. One-shot only: refused with `--session`, `--resume` and `import`. Refused when `DSH_CC_NO_WRITE` is set. A run that changes `.git/hooks`, `.git/config` or `.claude/` fails and names the files; relay that to the user. This copy differs from upstream on purpose, where `--write` includes the shell.
- `--session`: run through the shared broker and record a resumable dsh session id.
- `--resume` (or `--resume-last`): continue the most recent recorded dsh session; new text becomes the follow-up prompt, empty means "continue". The resume is validated against the live broker runtime — if the broker was stopped or restarted since, the command errors and asks for a fresh `--session` instead of silently starting over (relay that to the user).
- `--model <name>` / `--effort low|high|max`: per-run model selection (ignored on `--resume`; the broker keeps its startup model). Defaults: `deepseek-v4-flash` at effort `max`. Only Flash models run: any other id, `deepseek-v4-pro` included, is refused. `low` is in the official schema; `medium` is not. A vision id such as `deepseek-v4-flash-vision-exp` does not attach Claude chat images — this plugin sends text only.
- `--mode minimal|standard|anchored-standard`: agent mode. Default `standard` (full dsh toolset from request #1, no overlay). `minimal` locks bash + str_replace_editor for the whole run. `anchored-standard` shows that pair until this session records a tool call or assistant reply, then restores the full catalog. Ignored on `--resume`; a live broker keeps its startup mode, and a `--session` run whose mode differs from the live broker errors with a `/dsh:stop --broker` hint — relay that to the user. `/dsh:setup --mode <m>` persists a machine default.
- `--background`: queue the run, return a run id, check with `/dsh:runs` or `/dsh:tail`. Once the id is back, start `node "${CLAUDE_PLUGIN_ROOT}/scripts/dsh-bridge.mjs" tail <run-id> --follow --no-reasoning` as a separate `run_in_background` Bash call described `dsh <run-id> log`, so the user can watch the run in `/tasks`; it only reads and ends with the run.

Before suggesting `--resume`, you may probe availability with:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/dsh-bridge.mjs" run-resume-candidate
```

End every prompt you send to dsh with: "If details are missing, stop and list your questions, each with 2-4 options and the recommended one first marked (Recommended); do not guess." dsh cannot ask the user itself: its `ask_user_question` tool does not reach the user through the bridge. When the result is a list of questions, ask the user with AskUserQuestion and never answer on their behalf, then send the answers back: with `--resume` after a read-only `--session` run, or as a fresh run with the answers in the prompt after a `--write` run (write runs are one-shot).

Present the run output verbatim, including the footer line with the run id and session id.
