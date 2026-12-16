/** Shared test helpers: temp dirs and env isolation. */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { formatWindowsWrapper } from "../plugins/dsh/scripts/lib/launch.mjs";

export const WINDOWS = process.platform === "win32";

// Run from a Claude Code session, DSH_CC_PLUGIN_DATA names the real data folder and wins over
// the per-test CLAUDE_PLUGIN_DATA: drop it before any test or child process reads it.
delete process.env.DSH_CC_PLUGIN_DATA;

/** Write an executable `<dir>/<name>` running a node script (a `.cmd` on Windows); returns its path. */
export function writeLauncher(dir, name, script) {
  const file = path.join(dir, WINDOWS ? `${name}.cmd` : name);
  const text = WINDOWS ? formatWindowsWrapper(process.execPath, script) : `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`;
  fs.writeFileSync(file, text, { mode: 0o755 });
  return file;
}

/** Create a unique temp dir and return its path. */
export function makeTempDir(prefix = "dsh-plugin-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/** Set env vars for the duration of `fn`, restoring afterwards. */
export async function withEnv(overrides, fn) {
  const saved = {};
  for (const [key, value] of Object.entries(overrides)) {
    saved[key] = process.env[key];
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  try {
    return await fn();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
}
