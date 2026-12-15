/**
 * This copy's `--write`: file edits only, no shell, on every platform. The
 * overlays, the gates before a run, and the protected-files check after it.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { makeTempDir, writeLauncher } from "./helpers.mjs";

import {
  buildModeOverlayYaml,
  buildUnattendedOverlayYaml,
  MINIMAL_MODE_DISABLED_ROWS,
  writeModeOverlay
} from "../plugins/dsh/scripts/lib/dsh.mjs";
import { renderTaskResult } from "../plugins/dsh/scripts/lib/render.mjs";
import {
  assertWriteRunAllowed,
  diffProtectedPaths,
  isPathInside,
  snapshotProtectedPaths
} from "../plugins/dsh/scripts/lib/write-guard.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FAKE_DSH = path.join(HERE, "fake-dsh-fixture.mjs");
const BRIDGE = path.join(HERE, "..", "plugins", "dsh", "scripts", "dsh-bridge.mjs");
const SHELL_ROWS = ["tool-bash", "tool-pwsh", "tool-workflow"];

const disabledRows = (yaml) => [...yaml.matchAll(/- id: (\S+)\n  disabled: true/g)].map((match) => match[1]);

/**
 * A git workspace, plugin data and a fake dsh. The bridge gets its own temp
 * folder (TEMP/TMP/TMPDIR), so the state folder is not under its os.tmpdir().
 */
function writeRunFixture({ pluginData = null } = {}) {
  const dir = makeTempDir("dsh-write-");
  const workspace = makeTempDir("ws-write-");
  assert.equal(spawnSync("git", ["init", "-q"], { cwd: workspace }).status, 0);
  const bridgeTemp = makeTempDir("bridge-tmp-");
  const recordFile = path.join(dir, "record.json");
  const env = {
    ...process.env,
    CLAUDE_PLUGIN_DATA: pluginData ?? dir,
    DSH_BINARY: writeLauncher(dir, "dsh", FAKE_DSH),
    FAKE_DSH_RECORD_FILE: recordFile,
    TEMP: bridgeTemp,
    TMP: bridgeTemp,
    TMPDIR: bridgeTemp
  };
  delete env.DSH_CC_NO_WRITE;
  const runBridge = (args, extraEnv = {}) =>
    spawnSync(process.execPath, [BRIDGE, ...args, "--cwd", workspace], {
      encoding: "utf8",
      env: { ...env, ...extraEnv },
      timeout: 30_000
    });
  const record = () => JSON.parse(fs.readFileSync(recordFile, "utf8"));
  const patches = () => {
    const { argv } = record();
    return argv.map((arg, index) => (argv[index - 1] === "--patch" ? fs.readFileSync(arg, "utf8") : "")).join("\n");
  };
  return { dir, workspace, recordFile, env, runBridge, record, patches };
}

test("a write run's unattended overlay has no code-running tool and pins native tools, on win32 and linux", () => {
  for (const platform of ["win32", "linux"]) {
    const yaml = buildUnattendedOverlayYaml("workspace-write", { platform });
    assert.deepEqual(disabledRows(yaml), SHELL_ROWS, platform);
    assert.ok(yaml.includes("- id: tools\n  config:\n    mode: native\n"), platform);
    assert.match(yaml, /sandbox: 'workspace-write'/);
    assert.match(yaml, /policy: never/);
  }
  // Read-only keeps what it had: no shell on Windows only, no tools row.
  assert.deepEqual(disabledRows(buildUnattendedOverlayYaml("read-only", { platform: "win32" })), ["tool-pwsh", "tool-workflow"]);
  assert.deepEqual(disabledRows(buildUnattendedOverlayYaml("read-only", { platform: "linux" })), []);
  for (const platform of ["win32", "linux"]) {
    assert.doesNotMatch(buildUnattendedOverlayYaml("read-only", { platform }), /id: tools\n/);
  }
});

test("a write run's mode overlays give file tools, never a shell row config", () => {
  for (const platform of ["win32", "linux"]) {
    const minimal = buildModeOverlayYaml("minimal", { permissionMode: "workspace-write", platform, bootstrapModulePath: "/x/tool-bootstrap.mjs" });
    const disabled = disabledRows(minimal);
    for (const row of SHELL_ROWS) {
      assert.ok(disabled.includes(row), `${platform}: ${row} disabled`);
    }
    for (const row of MINIMAL_MODE_DISABLED_ROWS.filter((id) => !["tool-fs", "tool-fs-search"].includes(id))) {
      assert.ok(disabled.includes(row), `${platform}: ${row} disabled`);
    }
    assert.ok(!disabled.includes("tool-fs") && !disabled.includes("tool-fs-search"), platform);
    assert.doesNotMatch(minimal, /enableRunInBackground/);
    assert.doesNotMatch(minimal, /- id: tool-(bash|pwsh)\n  config:/);
    assert.ok(minimal.includes("bootstrapTools: [glob, grep, read, edit, write]"), platform);

    const anchored = buildModeOverlayYaml("anchored-standard", { permissionMode: "workspace-write", platform, bootstrapModulePath: "/x/tool-bootstrap.mjs" });
    assert.ok(anchored.includes("bootstrapTools: [glob, grep, read, edit, write]"), platform);
  }
  // Read-only on linux still starts with the shell.
  assert.ok(
    buildModeOverlayYaml("minimal", { permissionMode: "read-only", platform: "linux", bootstrapModulePath: "/x/b.mjs" }).includes(
      "bootstrapTools: [bash, str_replace_editor]"
    )
  );

  // Each variant has its own file, so concurrent runs never share one.
  const dir = makeTempDir();
  const write = writeModeOverlay(dir, "minimal", { permissionMode: "workspace-write" });
  const readOnly = writeModeOverlay(dir, "minimal", { permissionMode: "read-only" });
  assert.ok(write.endsWith("mode-minimal-write.yml"));
  assert.notEqual(write, readOnly);
});

test("the footer says a write run has no shell", () => {
  const text = (write) => renderTaskResult({ rawOutput: "done", failureMessage: "" }, { title: "DSH Delegate", jobId: "run-1", write, agentMode: "standard" });
  assert.match(text(true), /sandbox: workspace-write \(no shell\)/);
  assert.match(text(false), /sandbox: read-only\n$/);
});

test("write runs are allowed by default and compose with no shell", () => {
  const { runBridge, record, patches } = writeRunFixture();
  for (const mode of ["standard", "minimal", "anchored-standard"]) {
    const result = runBridge(["run", "--write", "--mode", mode, "edit a file"]);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /sandbox: workspace-write \(no shell\)/);
    assert.doesNotMatch(result.stderr, /can delete/);
    assert.equal(record().env.DSH_PERMISSION_MODE, "workspace-write");
    const yaml = patches();
    for (const row of SHELL_ROWS) {
      assert.ok(yaml.includes(`- id: ${row}\n  disabled: true`), `${mode}: ${row}`);
    }
    assert.ok(yaml.includes("- id: tools\n  config:\n    mode: native"), mode);
    assert.doesNotMatch(yaml, /enableRunInBackground/);
  }
});

test("DSH_CC_NO_WRITE stays an off switch for every write run", () => {
  const { runBridge, recordFile } = writeRunFixture();
  for (const args of [["run", "--write", "task"], ["run", "--background", "--write", "task"], ["import", "--write"]]) {
    const refused = runBridge(args, { DSH_CC_NO_WRITE: "1" });
    assert.equal(refused.status, 1, args.join(" "));
    assert.match(refused.stderr, /--write is turned off here: DSH_CC_NO_WRITE is set.*has no shell/);
  }
  assert.equal(fs.existsSync(recordFile), false, "dsh never ran");
});

test("--write is one-shot only: --session, --resume and import are refused before anything runs", () => {
  const { dir, runBridge, recordFile } = writeRunFixture();
  for (const [args, flag] of [
    [["run", "--write", "--session", "task"], "--session"],
    [["run", "--write", "--resume"], "--resume"],
    [["run", "--write", "--resume-last"], "--resume"],
    [["import", "--write"], "import"]
  ]) {
    const refused = runBridge(args);
    assert.equal(refused.status, 1, args.join(" "));
    assert.ok(refused.stderr.includes(`--write cannot be combined with ${flag}: write runs are one-shot only`), refused.stderr);
  }
  assert.equal(fs.existsSync(recordFile), false, "dsh never ran");
  assert.equal(fs.existsSync(path.join(dir, "state")) ? fs.readdirSync(path.join(dir, "state")).length : 0, 0, "no job was recorded");
});

test("a write run is refused when its state folder is in the temp folder or the workspace", () => {
  // Plugin data under the bridge's own temp folder, and no plugin data at all (the temp fallback).
  const { runBridge, recordFile, workspace } = writeRunFixture();
  const bridgeTemp = makeTempDir("bridge-tmp-");
  for (const extraEnv of [
    { TEMP: bridgeTemp, TMP: bridgeTemp, TMPDIR: bridgeTemp, CLAUDE_PLUGIN_DATA: path.join(bridgeTemp, "data") },
    { CLAUDE_PLUGIN_DATA: "" }
  ]) {
    const refused = runBridge(["run", "--write", "task"], extraEnv);
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /state folder .* is inside the temp folder/);
  }
  const inside = runBridge(["run", "--write", "task"], { CLAUDE_PLUGIN_DATA: path.join(workspace, ".plugin-data") });
  assert.equal(inside.status, 1);
  assert.match(inside.stderr, /state folder .* is inside the workspace/);
  assert.equal(fs.existsSync(recordFile), false, "dsh never ran");

  // Read-only runs keep the temp fallback.
  const readOnly = runBridge(["run", "task"], { CLAUDE_PLUGIN_DATA: "" });
  assert.equal(readOnly.status, 0, readOnly.stderr);
});

test("a write run that changes .git/hooks, .git/config or .claude fails and names the files", () => {
  const { runBridge } = writeRunFixture();
  for (const file of [".git/hooks/pre-commit", ".git/config", ".claude/settings.json"]) {
    const result = runBridge(["run", "--write", "--json", "task"], { FAKE_DSH_WRITE_FILE: file });
    assert.equal(result.status, 1, `${file}: ${result.stderr}`);
    const payload = JSON.parse(result.stdout);
    assert.equal(payload.status, 1);
    assert.ok(payload.protectedChanges.some((change) => change.path === file), JSON.stringify(payload.protectedChanges));

    const rendered = runBridge(["run", "--write", "task"], { FAKE_DSH_WRITE_FILE: file });
    assert.equal(rendered.status, 1);
    assert.match(rendered.stdout, /changed files that make git or Claude Code run code/);
    assert.ok(rendered.stdout.includes(file), rendered.stdout);
  }
  // An ordinary edit passes; a read-only run is never checked.
  const edit = runBridge(["run", "--write", "task"], { FAKE_DSH_WRITE_FILE: "a.txt" });
  assert.equal(edit.status, 0, edit.stderr);
});

test("write-guard helpers: containment, snapshots and diffs", () => {
  const root = makeTempDir("guard-");
  assert.ok(isPathInside(path.join(root, "a", "b"), root));
  assert.ok(isPathInside(root, root));
  assert.ok(!isPathInside(`${root}-sibling`, root));
  if (process.platform === "win32") {
    assert.ok(isPathInside(path.join(root, "A").toUpperCase(), root.toLowerCase(), "win32"));
  }

  fs.mkdirSync(path.join(root, ".git", "hooks"), { recursive: true });
  fs.writeFileSync(path.join(root, ".git", "config"), "[core]\n");
  const before = snapshotProtectedPaths(root);
  fs.writeFileSync(path.join(root, ".git", "hooks", "post-checkout"), "#!/bin/sh\n");
  fs.writeFileSync(path.join(root, ".git", "config"), "[core]\n\thooksPath = x\n");
  fs.mkdirSync(path.join(root, ".claude"));
  fs.writeFileSync(path.join(root, "unrelated.txt"), "x");
  assert.deepEqual(diffProtectedPaths(before, snapshotProtectedPaths(root)), [
    { path: ".claude", change: "created" },
    { path: ".git/config", change: "modified" },
    { path: ".git/hooks/post-checkout", change: "created" }
  ]);

  assert.throws(
    () => assertWriteRunAllowed({ workspaceRoot: root, stateDir: path.join(root, "s"), env: {}, tmpDir: makeTempDir("t-") }),
    /inside the workspace/
  );
  assert.doesNotThrow(() => assertWriteRunAllowed({ workspaceRoot: root, stateDir: makeTempDir("s-"), env: {}, tmpDir: makeTempDir("t-") }));
});

test("the docs that shape dsh prompts say --write has no shell and ask for questions, not guesses", () => {
  const ask = "If details are missing, stop and list your questions, each with 2-4 options and the recommended one first marked (Recommended); do not guess.";
  const plugin = path.join(HERE, "..", "plugins", "dsh");
  for (const relative of ["commands/run.md", "commands/delegate.md", "agents/dsh-delegate.md", "skills/dsh-delegate-runtime/SKILL.md"]) {
    const text = fs.readFileSync(path.join(plugin, relative), "utf8");
    assert.ok(text.includes(ask), `${relative} carries the questions rule`);
    assert.match(text, /no shell/i, `${relative} says --write has no shell`);
    assert.doesNotMatch(text, /commands can delete/i, relative);
  }
});
