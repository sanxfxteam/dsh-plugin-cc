/**
 * Windows launch resolution. `npm`, `pnpm` and an npm-installed `dsh` are
 * `.cmd` shims there: Node cannot spawn them without a shell, and cmd.exe
 * would reparse the arguments (a prompt holds newlines, quotes and `%`). So
 * the shim is read and its script runs under node directly. On every other
 * platform the command passes through untouched.
 */

import fs from "node:fs";
import path from "node:path";
import process from "node:process";

const SCRIPT_EXTENSION = /\.[cm]?js$/i;
// npm's own npm.cmd (%~dp0\...) and the cmd-shim launchers (%dp0%\...), whose
// target is a script or, since pnpm 12, a program. node.exe is only the runner.
const SHIM_TARGET = /%(?:~dp0|dp0%)[\\/]*(?!node\.exe")([^"%\r\n]+\.(?:[cm]?js|exe))"/gi;
// The wrapper /dsh:setup writes (see formatWindowsWrapper).
const MANAGED_WRAPPER = /^@"([^"\r\n]+)" "([^"\r\n]+\.[cm]?js)" %\*\r?$/m;

function isFile(file) {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

function envValue(env, name) {
  // A copied env object loses Windows' case-insensitive lookup; when it holds
  // both Path and PATH, the first in sort order wins, as in child_process.
  const key = Object.keys(env)
    .filter((candidate) => candidate.toLowerCase() === name.toLowerCase())
    .sort()[0];
  return key ? env[key] : undefined;
}

/** The file a command names; a bare name is never taken from the current folder. */
function locate(command, env, cwd) {
  const candidates = (base) =>
    path.extname(base) ? [base, `${base}.exe`, `${base}.cmd`] : [`${base}.exe`, `${base}.cmd`, base];
  if (/[\\/]/.test(command)) {
    return candidates(path.resolve(cwd ?? process.cwd(), command)).find(isFile) ?? null;
  }
  for (const entry of String(envValue(env, "PATH") ?? "").split(";")) {
    const dir = entry.trim().replace(/^"(.*)"$/, "$1");
    if (!path.isAbsolute(dir)) {
      continue;
    }
    const found = candidates(path.join(dir, command)).find(isFile);
    if (found) {
      return found;
    }
  }
  return null;
}

function nodeFor(dir) {
  const sibling = path.join(dir, "node.exe");
  return isFile(sibling) ? sibling : process.execPath;
}

/** Text of the Windows wrapper: runnable by hand, and readable by resolveLaunch. */
export function formatWindowsWrapper(nodeCommand, scriptPath) {
  const quote = (value) => `"${String(value).replace(/%/g, "%%")}"`;
  return `@${quote(nodeCommand)} ${quote(scriptPath)} %*\r\n`;
}

/**
 * Resolve a command to something `spawn` can start without a shell.
 * An unknown `.cmd` / `.bat` throws: running it would need cmd.exe.
 */
export function resolveLaunch(command, args = [], { env = process.env, cwd = undefined, platform = process.platform } = {}) {
  if (platform !== "win32") {
    return { command, args };
  }
  const file = locate(command, env, cwd);
  if (!file) {
    return { command, args }; // spawn reports ENOENT, as on other platforms
  }
  if (SCRIPT_EXTENSION.test(file)) {
    return { command: process.execPath, args: [file, ...args] };
  }
  if (/\.(cmd|bat)$/i.test(file)) {
    const text = fs.readFileSync(file, "utf8");
    const managed = text.match(MANAGED_WRAPPER);
    if (managed) {
      const [node, script] = managed.slice(1).map((value) => value.replace(/%%/g, "%"));
      return { command: node, args: [script, ...args] };
    }
    const dir = path.dirname(file);
    // npm.cmd names npm-prefix.js before npm-cli.js: the last one is the CLI.
    const target = [...text.matchAll(SHIM_TARGET)]
      .map((match) => path.join(dir, match[1]))
      .filter(isFile)
      .at(-1);
    if (!target) {
      throw new Error(`Cannot run ${file} without cmd.exe: it is not an npm launcher. Point at an .exe or a .js file instead.`);
    }
    return SCRIPT_EXTENSION.test(target) ? { command: nodeFor(dir), args: [target, ...args] } : { command: target, args };
  }
  if (!path.extname(file) && /^#!.*\bnode\b/.test(fs.readFileSync(file, "utf8").slice(0, 200))) {
    return { command: process.execPath, args: [file, ...args] };
  }
  return { command: file, args };
}
