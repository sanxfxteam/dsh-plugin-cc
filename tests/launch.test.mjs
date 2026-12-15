import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { makeTempDir, WINDOWS } from "./helpers.mjs";

import { formatWindowsWrapper, resolveLaunch } from "../plugins/dsh/scripts/lib/launch.mjs";
import { binaryAvailable, runCommand } from "../plugins/dsh/scripts/lib/process.mjs";

const windowsOnly = { skip: !WINDOWS && "Windows launch rules" };

test("other platforms launch the command untouched", () => {
  assert.deepEqual(resolveLaunch("npm", ["a b"], { platform: "linux" }), { command: "npm", args: ["a b"] });
});

test("npm and cmd-shim launchers run their script under node", windowsOnly, () => {
  const dir = makeTempDir("shims-");
  for (const name of ["npm-prefix.js", "npm-cli.js", "pnpm.cjs"]) {
    fs.writeFileSync(path.join(dir, name), "");
  }
  fs.writeFileSync(
    path.join(dir, "npm.cmd"),
    'SET "NPM_PREFIX_JS=%~dp0\\npm-prefix.js"\r\nSET "NPM_CLI_JS=%~dp0\\npm-cli.js"\r\n"%NODE_EXE%" "%NPM_CLI_JS%" %*\r\n'
  );
  fs.writeFileSync(path.join(dir, "pnpm.cmd"), '"%_prog%"  "%dp0%\\pnpm.cjs" %*\r\n');
  const env = { Path: dir };
  assert.deepEqual(resolveLaunch("npm", ["x"], { env }), { command: process.execPath, args: [path.join(dir, "npm-cli.js"), "x"] });
  assert.deepEqual(resolveLaunch("pnpm", [], { env }), { command: process.execPath, args: [path.join(dir, "pnpm.cjs")] });
});

test("a cmd-shim launcher of a program runs that program, not node.exe", windowsOnly, () => {
  const dir = makeTempDir("exe-shim-");
  fs.writeFileSync(path.join(dir, "node.exe"), "");
  fs.writeFileSync(path.join(dir, "real.exe"), "");
  fs.writeFileSync(path.join(dir, "pnpm.cmd"), 'IF EXIST "%dp0%\\node.exe" (\r\n)\r\n"%dp0%\\real.exe"   %*\r\n');
  assert.deepEqual(resolveLaunch("pnpm", ["x"], { env: { PATH: dir } }), { command: path.join(dir, "real.exe"), args: ["x"] });
});

test("an unknown batch file is refused, not handed to cmd.exe", windowsOnly, () => {
  const dir = makeTempDir("batch-");
  fs.writeFileSync(path.join(dir, "dsh.cmd"), "@echo off\r\necho ran > ran.txt\r\n");
  const probe = binaryAvailable(path.join(dir, "dsh.cmd"), ["--version"], { cwd: dir });
  assert.equal(probe.available, false);
  assert.match(probe.detail, /without cmd\.exe/);
  assert.equal(fs.existsSync(path.join(dir, "ran.txt")), false);
});

test("a bare command never comes from the current folder", windowsOnly, () => {
  const dir = makeTempDir("planted-");
  fs.writeFileSync(path.join(dir, "tool.cmd"), formatWindowsWrapper(process.execPath, path.join(dir, "x.js")));
  assert.deepEqual(resolveLaunch("tool", [], { env: { PATH: ".;" }, cwd: dir }), { command: "tool", args: [] });
});

test("the managed wrapper keeps every argument intact", windowsOnly, () => {
  const dir = makeTempDir("100% a&b ");
  const script = path.join(dir, "echo.mjs");
  fs.writeFileSync(script, "process.stdout.write(JSON.stringify(process.argv.slice(2)));");
  const wrapper = path.join(dir, "dsh.cmd");
  fs.writeFileSync(wrapper, formatWindowsWrapper(process.execPath, script));
  const args = ["line 1\nline 2", 'say "hi"', "%PATH%", "a & b | c > d", "^x", "caf\u00e9 \u4f60"];
  const result = runCommand(wrapper, args);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), args);
});
