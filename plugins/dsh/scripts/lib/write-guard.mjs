/**
 * Guards for `--write` runs. In this copy a write run is file edits only, with
 * no shell (lib/dsh.mjs `runsWithoutShell`); these checks keep that promise:
 *
 * - `assertWriteRunAllowed`: the DSH_CC_NO_WRITE off switch, one-shot only
 *   (a dsh session keeps the permissions it started with), and a state folder
 *   dsh's file tools cannot reach (they may write the workspace and the temp
 *   folder; the run's overlays and queued job files live in the state folder).
 * - `snapshotProtectedPaths` / `diffProtectedPaths`: files that make git or
 *   Claude Code run code later (`.git/hooks`, `.git/config`, a `.git` file,
 *   `.claude/`) are compared before and after the run; any change fails it.
 */

import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const NO_WRITE_ENV = "DSH_CC_NO_WRITE";

/** Workspace-relative paths a write run must leave alone. */
export const PROTECTED_PATHS = [".git", ".git/hooks", ".git/config", ".claude"];

const MAX_HASHED_BYTES = 16 * 1024 * 1024;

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
      `--write is refused: the bridge's state folder (${stateDir}) is inside the temp folder (${tmpDir}), which dsh's file tools may write, and the run's settings live there. Run it from Claude Code, which sets DSH_CC_PLUGIN_DATA, or set DSH_CC_PLUGIN_DATA to a folder outside the temp folder.`
    );
  }
  if (stateDir && workspaceRoot && isPathInside(stateDir, workspaceRoot)) {
    throw new Error(
      `--write is refused: the bridge's state folder (${stateDir}) is inside the workspace (${workspaceRoot}), which dsh's file tools may write, and the run's settings live there. Set DSH_CC_PLUGIN_DATA to a folder outside the workspace.`
    );
  }
}

function hashFile(file, size) {
  if (size > MAX_HASHED_BYTES) {
    return "unhashed";
  }
  return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function recordEntry(entries, absolute, relative, { recurse }) {
  let stat;
  try {
    stat = fs.lstatSync(absolute);
  } catch {
    return;
  }
  if (stat.isSymbolicLink()) {
    let target = "";
    try {
      target = fs.readlinkSync(absolute);
    } catch {
      // Unreadable link: its presence is still recorded.
    }
    entries.set(relative, `link:${target}`);
    return;
  }
  if (stat.isDirectory()) {
    entries.set(relative, "dir");
    if (!recurse) {
      return;
    }
    let names = [];
    try {
      names = fs.readdirSync(absolute);
    } catch {
      return;
    }
    for (const name of names) {
      recordEntry(entries, path.join(absolute, name), `${relative}/${name}`, { recurse });
    }
    return;
  }
  let digest;
  try {
    digest = hashFile(absolute, stat.size);
  } catch {
    digest = "unreadable";
  }
  entries.set(relative, `file:${stat.size}:${Math.trunc(stat.mtimeMs)}:${digest}`);
}

/** Record every protected file under the workspace: kind, size, mtime, sha256. */
export function snapshotProtectedPaths(workspaceRoot) {
  const entries = new Map();
  for (const relative of PROTECTED_PATHS) {
    // `.git` itself only by kind (a worktree's `.git` file is hashed); its
    // listed children are walked.
    recordEntry(entries, path.join(workspaceRoot, ...relative.split("/")), relative, { recurse: relative !== ".git" });
  }
  return entries;
}

/** Changes between two snapshots: [{ path, change: created|deleted|modified }], sorted. */
export function diffProtectedPaths(before, after) {
  const changes = [];
  for (const [relative, signature] of after) {
    if (!before.has(relative)) {
      changes.push({ path: relative, change: "created" });
    } else if (before.get(relative) !== signature) {
      changes.push({ path: relative, change: "modified" });
    }
  }
  for (const relative of before.keys()) {
    if (!after.has(relative)) {
      changes.push({ path: relative, change: "deleted" });
    }
  }
  return changes.sort((a, b) => a.path.localeCompare(b.path));
}

/** The loud failure text for protected changes. */
export function formatProtectedChanges(changes) {
  return [
    "This write run changed files that make git or Claude Code run code; the run is marked failed.",
    ...changes.map(({ path: relative, change }) => `  ${change}: ${relative}`),
    "Check and undo them before running git or Claude Code in this repository."
  ].join("\n");
}
