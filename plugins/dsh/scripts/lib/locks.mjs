/**
 * Stored lockfiles for the Windows install (scripts/lock/). dsh pins its own
 * packages but takes the rest of its tree by range, so a release of any
 * dependency can change what a fresh install gets. Setup installs the CLI
 * and the cc profile from these files with `--frozen-lockfile` instead, so
 * every machine runs the tree this release was tested with.
 * scripts/refresh-locks.mjs (repository root) regenerates them.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

export const LOCK_DIR = "lock";
export const LOCK_FILES = ["package.json", "pnpm-workspace.yaml", "pnpm-lock.yaml"];
export const LOCK_KINDS = ["cli", "cc"];
/** `npmLockId` of an install made with `/dsh:setup --unlocked`. */
export const UNLOCKED = "unlocked";
/** Tests point this at their own lock set; an empty folder means none. */
export const LOCK_DIR_ENV = "DSH_CC_LOCK_DIR";

const SCRIPTS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** pnpm-workspace.yaml lines: own root (`packages: [.]`) and the overrides. */
export function pnpmWorkspaceYaml(pins, { header = null, packages = true, extra = [] } = {}) {
  const lines = header ? [header] : [];
  if (packages) {
    lines.push("packages:", "  - .");
  }
  lines.push(...extra, "overrides:");
  for (const [name, version] of Object.entries(pins)) {
    lines.push(`  '${name}': ${version}`);
  }
  return `${lines.join("\n")}\n`;
}

/**
 * The lock set this machine installs from, or null: only on Windows (other
 * platforms install the CLI with npm) and only when every file is there.
 * `id` hashes all six files, line endings normalized, so a git checkout
 * with autocrlf gets the same id.
 */
export function readLockSet(env = process.env) {
  const override = String(env?.[LOCK_DIR_ENV] ?? "").trim();
  if (!override && process.platform !== "win32") {
    return null;
  }
  const root = override || path.join(SCRIPTS_DIR, LOCK_DIR);
  const hash = crypto.createHash("sha256");
  for (const kind of LOCK_KINDS) {
    for (const name of LOCK_FILES) {
      const file = path.join(root, kind, name);
      if (!fs.existsSync(file)) {
        return null;
      }
      hash.update(`${kind}/${name}\n`);
      hash.update(fs.readFileSync(file, "utf8").replace(/\r\n/g, "\n"));
    }
  }
  let meta = {};
  try {
    meta = JSON.parse(fs.readFileSync(path.join(root, "lock.json"), "utf8"));
  } catch {
    // lock.json only informs error messages.
  }
  return { id: hash.digest("hex").slice(0, 12), root, meta };
}

/** Copy one kind's stored files into `dir`. */
export function copyLockFiles(lockSet, kind, dir) {
  fs.mkdirSync(dir, { recursive: true });
  for (const name of LOCK_FILES) {
    fs.copyFileSync(path.join(lockSet.root, kind, name), path.join(dir, name));
  }
}

/** Sentence for a failed frozen install: the two pnpm versions and the way out. */
export function lockFailureHint(lockSet, localPnpm) {
  const recorded = lockSet.meta?.pnpm ? `, the lockfiles were made with pnpm ${lockSet.meta.pnpm}` : "";
  return `This machine has pnpm ${localPnpm || "(unknown)"}${recorded}. Update pnpm and rerun /dsh:setup; to install without the stored lockfiles (unlocked, untested versions), run /dsh:setup --unlocked.`;
}

/** True when `dir`'s pnpm-lock.yaml is missing or differs from the stored one. */
export function lockFileDrift(lockSet, kind, dir) {
  const read = (file) => {
    try {
      return fs.readFileSync(file, "utf8").replace(/\r\n/g, "\n");
    } catch {
      return null;
    }
  };
  const installed = read(path.join(dir, "pnpm-lock.yaml"));
  return installed === null || installed !== read(path.join(lockSet.root, kind, "pnpm-lock.yaml"));
}
