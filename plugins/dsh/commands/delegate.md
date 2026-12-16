---
description: Delegate a task in the background / 在后台委派大型任务
allowed-tools: ["Bash", "Task", "AskUserQuestion"]
---

Delegate the described task to DeepSeek Harness. For substantial tasks, prefer the `dsh-delegate` subagent (it manages the run lifecycle without cluttering this conversation). For quick tasks, call the bridge directly:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/dsh-bridge.mjs" run --background --write "$ARGUMENTS"
```

Rules:
- Include `--write` only when the task is supposed to modify files; omit it for analysis/investigation tasks. A `--write` run edits files only, with no shell: dsh cannot build, test or use git, so plan to do that yourself when it finishes (this differs from upstream on purpose).
- End the task text with: "If details are missing, stop and list your questions, each with 2-4 options and the recommended one first marked (Recommended); do not guess." dsh cannot reach the user itself. When the result is a list of questions, ask the user with AskUserQuestion (never answer for them) and send the answers as a new run (a `--write` run is one-shot).
- Immediately relay the returned run id to the user, then start the live log as a separate Bash call with `run_in_background: true` and the description `dsh <run-id> log`: `node "${CLAUDE_PLUGIN_ROOT}/scripts/dsh-bridge.mjs" tail <run-id> --follow --no-reasoning`. It only reads the log and exits by itself when the run ends; the user watches it in `/tasks` (Enter opens it). Then continue with other work.
- Check progress with `/dsh:runs <run-id>` or `/dsh:tail <run-id>`, and fetch the result with `/dsh:show <run-id>` when it finishes.
