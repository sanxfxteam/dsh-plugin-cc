/**
 * Guards for `--write` runs. In this copy a write run is file edits only, with
 * no shell (lib/dsh.mjs `runsWithoutShell`); these checks keep that promise:
 *
 * - `assertWriteRunAllowed`: the DSH_CC_NO_WRITE off switch, one-shot only
 *   (a dsh session keeps the permissions it started with), and a state folder
 *   dsh's file tools cannot reach (they may write the workspace and the temp
 *   folder; the run's overlays and queued job files live in the state folder).
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const NO_WRITE_ENV = "DSH_CC_NO_WRITE";

/** True when DSH_CC_NO_WRITE turns write runs off. */
export function writeRunsTurnedOff(env = process.env) {
  return /^(1|true|yes)$/i.test(String(env[NO_WRITE_ENV] ?? "").trim());
}

/** Resolve symlinks and 8.3 names of the longest existing ancestor, keep the rest. */
function canonicalPath(target) {
  let current = path.resolve(target);
  const rest = [];
  for (;;) {
    try {
      return path.join(fs.realpathSync.native(current), ...rest);
    } catch {
      const parent = path.dirname(current);
      if (parent === current) {
        return path.join(current, ...rest);
      }
      rest.unshift(path.basename(current));
      current = parent;
    }
  }
}

/** True when `child` is `parent` or inside it (case-insensitive on Windows). */
export function isPathInside(child, parent, platform = process.platform) {
  const fold = (value) => (platform === "win32" ? value.toLowerCase() : value);
  const relative = path.relative(fold(canonicalPath(parent)), fold(canonicalPath(child)));
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

/**
 * Throw when a write run may not start. `broker` names what would make it a
 * session run (`--session`, `--resume`, `import`), or is null for a one-shot.
 */
export function assertWriteRunAllowed({ workspaceRoot, stateDir, broker = null, env = process.env, tmpDir = os.tmpdir() }) {
  if (writeRunsTurnedOff(env)) {
    throw new Error(
      `--write is turned off here: ${NO_WRITE_ENV} is set (usually by this project's .claude/settings.json). A write run edits files inside this repository and has no shell; unset ${NO_WRITE_ENV} to allow it, or run without --write.`
    );
  }
  if (broker) {
    throw new Error(
      `--write cannot be combined with ${broker}: write runs are one-shot only, because a dsh session keeps the permissions it started with. Run /dsh:run --write <task> on its own.`
    );
  }
  if (stateDir && isPathInside(stateDir, tmpDir)) {
    throw new Error(
      `--write is refused: the bridge's state folder (${stateDir}) is inside the temp folder (${tmpDir}), which dsh's file tools may write, and the run's settings live there. Run it from Claude Code, which sets CLAUDE_PLUGIN_DATA, or set CLAUDE_PLUGIN_DATA to a folder outside the temp folder.`
    );
  }
  if (stateDir && workspaceRoot && isPathInside(stateDir, workspaceRoot)) {
    throw new Error(
      `--write is refused: the bridge's state folder (${stateDir}) is inside the workspace (${workspaceRoot}), which dsh's file tools may write, and the run's settings live there. Set CLAUDE_PLUGIN_DATA to a folder outside the workspace.`
    );
  }
}
