---
description: Read a run's dsh log, live or finished / 查看任务的 dsh 日志（运行中或已完成）
allowed-tools: ["Bash"]
---

Show what a run is doing or did, read from its dsh session log: status, elapsed time, the last tool calls (✓ ok, ✗ failed, … running) and the latest thinking or text, then the final answer when it has finished. Defaults to the newest active run, else the newest run:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/dsh-bridge.mjs" tail "$ARGUMENTS"
```

Flags: `[run-id]`, `--lines N` (tool calls, default 10), `--reasoning` (more thinking, about 4000 characters), `--no-reasoning` (tool calls and text only), `--json`.

Present the output verbatim. It only reads the log: it never stops or changes the run. If the session line says the match was by start time only, say so. To watch a run as it goes, start `tail <run-id> --follow --no-reasoning` as a background Bash call (it prints new tool calls and text every 2 s and ends with the run), so the user can open it from `/tasks`; never run `--follow` in the foreground.
