import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

import { makeTempDir, WINDOWS, withEnv, writeLauncher } from "./helpers.mjs";

import {
  brokerRequest,
  ensureBroker,
  getBrokerStatus,
  resolveBrokerPaths,
  stopBroker
} from "../plugins/dsh/scripts/lib/broker-client.mjs";
import { resolveStateDir } from "../plugins/dsh/scripts/lib/state.mjs";

const TESTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const BROKER_SCRIPT = path.join(TESTS_DIR, "..", "plugins", "dsh", "scripts", "dsh-broker.mjs");

/** Count live broker daemons serving this state dir. */
function countBrokerDaemons(stateDir) {
  const out = WINDOWS
    ? execFileSync(
        "powershell.exe",
        ["-NoProfile", "-Command", "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | ForEach-Object CommandLine"],
        { encoding: "utf8" }
      )
    : execFileSync("ps", ["ax", "-o", "command="], { encoding: "utf8" });
  return out.split("\n").filter((line) => line.includes("dsh-broker.mjs") && line.includes(stateDir)).length;
}

/**
 * A wrapper `dsh` that records its argv (`--profile cc --patch ...`), then
 * becomes the fake SDK runtime, so the broker's spawn path runs unmodified.
 */
function writeFakeRuntimeWrapper(dir) {
  const runtime = pathToFileURL(path.join(TESTS_DIR, "fake-sdk-runtime.mjs")).href;
  const script = path.join(dir, "runtime.mjs");
  fs.writeFileSync(
    script,
    [
      'import fs from "node:fs";',
      `fs.writeFileSync(${JSON.stringify(path.join(dir, "runtime-argv.txt"))}, process.argv.slice(2).join("\\n"));`,
      `await import(${JSON.stringify(runtime)});`
    ].join("\n")
  );
  return writeLauncher(dir, "dsh", script);
}

function readRuntimeArgv(dir) {
  return fs.readFileSync(path.join(dir, "runtime-argv.txt"), "utf8").split("\n").filter(Boolean);
}

test("broker multi-turn: session continuity, status, and shutdown", async () => {
  const dataDir = makeTempDir();
  const workspace = makeTempDir("ws-broker-");
  const binDir = makeTempDir("bin-");
  const wrapper = writeFakeRuntimeWrapper(binDir);

  await withEnv({ CLAUDE_PLUGIN_DATA: dataDir, DSH_BINARY: wrapper }, async () => {
    const socketPath = await ensureBroker(workspace, { permissionMode: "read-only" });

    const first = await brokerRequest(socketPath, "run", { prompt: "hello" }, { timeoutMs: 10_000 });
    assert.ok(first.sessionId.startsWith("cc-"));
    assert.equal(first.finalResponse, "turn 1: hello");

    const second = await brokerRequest(
      socketPath,
      "run",
      { sessionId: first.sessionId, prompt: "again" },
      { timeoutMs: 10_000 }
    );
    assert.equal(second.sessionId, first.sessionId);
    assert.equal(second.finalResponse, "turn 2: again", "same session accumulates turns");

    const fresh = await brokerRequest(socketPath, "run", { prompt: "other" }, { timeoutMs: 10_000 });
    assert.notEqual(fresh.sessionId, first.sessionId);
    assert.equal(fresh.finalResponse, "turn 1: other", "new session starts at turn 1");

    const status = await getBrokerStatus(workspace);
    assert.equal(status.runtimeAlive, true);
    assert.equal(status.busy, false);
    assert.equal(status.lastSessionId, fresh.sessionId);
    assert.equal(status.model, "deepseek-v4-flash", "broker sessions default to the plugin model");
    assert.equal(status.effort, "max", "broker sessions default to the plugin reasoning effort");
    assert.equal(status.mode, "standard", "broker sessions default to the plugin agent mode");

    // Standard applies no mode overlay; minimal/anchored-standard are opt-in.
    const runtimeArgv = readRuntimeArgv(binDir);
    assert.ok(!runtimeArgv.some((arg) => /mode-minimal(-no-shell)?\.yml$/.test(arg)));
    assert.ok(!runtimeArgv.some((arg) => /mode-anchored-standard(-no-shell)?\.yml$/.test(arg)));

    // A live broker's mode is fixed at spawn: asking for another mode is
    // an explicit refusal, never a silent divergence or a restart.
    await assert.rejects(
      () => ensureBroker(workspace, { permissionMode: "read-only", mode: "minimal" }),
      /runs mode standard.*resolved mode minimal.*\/dsh:stop --broker/s
    );

    assert.equal(await stopBroker(workspace), true);
    assert.equal(await getBrokerStatus(workspace), null);
  });
});

test("a minimal-mode broker composes the two-tool overlay and refuses a standard request", async () => {
  const dataDir = makeTempDir();
  const workspace = makeTempDir("ws-broker-minimal-");
  const binDir = makeTempDir("bin-");
  const wrapper = writeFakeRuntimeWrapper(binDir);

  await withEnv({ CLAUDE_PLUGIN_DATA: dataDir, DSH_BINARY: wrapper }, async () => {
    const socketPath = await ensureBroker(workspace, { permissionMode: "read-only", mode: "minimal" });
    // The runtime child spawns lazily on the first run; force it so the
    // recorded argv exists.
    await brokerRequest(socketPath, "run", { prompt: "hello" }, { timeoutMs: 10_000 });
    const status = await getBrokerStatus(workspace);
    assert.equal(status.mode, "minimal");

    const runtimeArgv = readRuntimeArgv(binDir);
    const modePatch = runtimeArgv.find((arg) => /mode-minimal(-no-shell)?\.yml$/.test(arg));
    assert.ok(modePatch, `runtime argv carries the mode overlay: ${runtimeArgv.join(" ")}`);
    assert.match(fs.readFileSync(modePatch, "utf8"), /- id: tool-subagent\n  disabled: true/);
    assert.match(fs.readFileSync(modePatch, "utf8"), /id: cc-tool-bootstrap/);

    await assert.rejects(
      () => ensureBroker(workspace, { permissionMode: "read-only", mode: "standard" }),
      /runs mode minimal.*resolved mode standard/s
    );

    assert.equal(await stopBroker(workspace), true);
  });
});

test("an anchored-standard broker inserts the bootstrap overlay and refuses other modes", async () => {
  const dataDir = makeTempDir();
  const workspace = makeTempDir("ws-broker-anchored-");
  const binDir = makeTempDir("bin-");
  const wrapper = writeFakeRuntimeWrapper(binDir);

  await withEnv({ CLAUDE_PLUGIN_DATA: dataDir, DSH_BINARY: wrapper }, async () => {
    const socketPath = await ensureBroker(workspace, {
      permissionMode: "read-only",
      mode: "anchored-standard"
    });
    await brokerRequest(socketPath, "run", { prompt: "hello" }, { timeoutMs: 10_000 });
    const status = await getBrokerStatus(workspace);
    assert.equal(status.mode, "anchored-standard");

    const runtimeArgv = readRuntimeArgv(binDir);
    const modePatch = runtimeArgv.find((arg) => /mode-anchored-standard(-no-shell)?\.yml$/.test(arg));
    assert.ok(modePatch, `runtime argv carries the anchored overlay: ${runtimeArgv.join(" ")}`);
    const yaml = fs.readFileSync(modePatch, "utf8");
    assert.match(yaml, /id: cc-tool-bootstrap/);
    assert.match(yaml, /includeRuntimeContext: false/);
    assert.match(yaml, /promoteOn: either/);
    assert.doesNotMatch(yaml, /id: tool-fs\n  disabled: true/);
    assert.ok(fs.existsSync(path.join(path.dirname(modePatch), "tool-bootstrap.mjs")));
    assert.ok(fs.existsSync(path.join(path.dirname(modePatch), "request-snapshot.mjs")));

    await assert.rejects(
      () => ensureBroker(workspace, { permissionMode: "read-only", mode: "minimal" }),
      /runs mode anchored-standard.*resolved mode minimal.*\/dsh:stop --broker/s
    );

    assert.equal(await stopBroker(workspace), true);
  });
});

test("a timed-out run frees the broker at the requested deadline", async () => {
  const dataDir = makeTempDir();
  const workspace = makeTempDir("ws-broker-timeout-");
  const binDir = makeTempDir("bin-");
  const wrapper = writeFakeRuntimeWrapper(binDir);

  await withEnv({ CLAUDE_PLUGIN_DATA: dataDir, DSH_BINARY: wrapper }, async () => {
    try {
      const socketPath = await ensureBroker(workspace, { permissionMode: "read-only" });
      const startedAt = Date.now();
      await assert.rejects(
        brokerRequest(socketPath, "run", { prompt: "hang", timeoutMs: 300 }, { timeoutMs: 10_000 }),
        /timed out after 300ms/
      );
      assert.ok(Date.now() - startedAt < 5000, "the 300ms request timeout must apply, not the 20-minute default");

      const status = await getBrokerStatus(workspace);
      assert.equal(status.busy, false, "the broker must free itself when a run times out");

      const next = await brokerRequest(socketPath, "run", { prompt: "hello" }, { timeoutMs: 10_000 });
      assert.equal(next.finalResponse, "turn 1: hello", "a new run must succeed right after a timeout");
    } finally {
      await stopBroker(workspace);
    }
  });
});

test("concurrent ensureBroker calls converge on exactly one daemon", async () => {
  const dataDir = makeTempDir();
  const workspace = makeTempDir("ws-broker-race-");
  const binDir = makeTempDir("bin-");
  const wrapper = writeFakeRuntimeWrapper(binDir);
  const env = { ...process.env, CLAUDE_PLUGIN_DATA: dataDir, DSH_BINARY: wrapper };
  const child = path.join(TESTS_DIR, "ensure-broker-child.mjs");

  await withEnv({ CLAUDE_PLUGIN_DATA: dataDir, DSH_BINARY: wrapper }, async () => {
    const stateDir = resolveStateDir(workspace);
    try {
      const runs = await Promise.all(
        [0, 1].map(
          () =>
            new Promise((resolve, reject) => {
              const proc = spawn(process.execPath, [child, workspace], { env, stdio: ["ignore", "pipe", "pipe"] });
              let stdout = "";
              let stderr = "";
              proc.stdout.on("data", (chunk) => (stdout += chunk));
              proc.stderr.on("data", (chunk) => (stderr += chunk));
              proc.on("error", reject);
              proc.on("close", (code) => resolve({ code, stdout, stderr }));
            })
        )
      );
      for (const run of runs) {
        assert.equal(run.code, 0, run.stderr);
      }
      const pids = runs.map((run) => JSON.parse(run.stdout).pid);
      assert.ok(pids[0], "first caller saw a broker");
      assert.equal(pids[0], pids[1], "both callers must land on the same daemon");
      assert.equal(countBrokerDaemons(stateDir), 1, "exactly one daemon may survive the race");

      const probe = await brokerRequest(resolveBrokerPaths(workspace).socketPath, "run", { prompt: "hello" }, { timeoutMs: 10_000 });
      assert.equal(probe.finalResponse, "turn 1: hello");
    } finally {
      await stopBroker(workspace);
    }
    // The shutdown RPC answers before the daemon finishes exiting; give it a
    // moment before asserting nothing survived.
    const deadline = Date.now() + 5000;
    while (countBrokerDaemons(stateDir) > 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.equal(countBrokerDaemons(stateDir), 0, "no orphan daemon after stopBroker");
  });
});

test("ensureBroker reclaims a stale start lock", async () => {
  const dataDir = makeTempDir();
  const workspace = makeTempDir("ws-broker-stale-");
  const binDir = makeTempDir("bin-");
  const wrapper = writeFakeRuntimeWrapper(binDir);

  await withEnv({ CLAUDE_PLUGIN_DATA: dataDir, DSH_BINARY: wrapper }, async () => {
    const { startLockFile } = resolveBrokerPaths(workspace);
    fs.mkdirSync(path.dirname(startLockFile), { recursive: true });
    fs.writeFileSync(startLockFile, JSON.stringify({ pid: 99999999, startedAt: new Date().toISOString() }));
    try {
      const socketPath = await ensureBroker(workspace, { permissionMode: "read-only" });
      assert.ok(socketPath);
      assert.ok(await getBrokerStatus(workspace));
      assert.equal(fs.existsSync(startLockFile), false, "the reclaimed lock is released after startup");
    } finally {
      await stopBroker(workspace);
    }
  });
});

test("a Pro model never starts a broker: ensureBroker and the daemon both refuse it", async () => {
  const dataDir = makeTempDir();
  const workspace = makeTempDir("ws-broker-pro-");
  const binDir = makeTempDir("bin-");
  const wrapper = writeFakeRuntimeWrapper(binDir);

  await withEnv({ CLAUDE_PLUGIN_DATA: dataDir, DSH_BINARY: wrapper, DSH_CC_MODEL: "deepseek-v4-pro" }, async () => {
    await assert.rejects(() => ensureBroker(workspace, { permissionMode: "read-only" }), /Flash models only/);
    await assert.rejects(
      () => ensureBroker(workspace, { permissionMode: "read-only", model: "deepseek-v4-pro" }),
      /Flash models only/
    );
    assert.equal(await getBrokerStatus(workspace), null);

    // Paths resolved inside withEnv: outside it they would land in the caller's real plugin data folder.
    const { socketPath } = resolveBrokerPaths(workspace);
    const daemon = spawnSync(
      process.execPath,
      [BROKER_SCRIPT, "serve", "--cwd", workspace, "--state-dir", resolveStateDir(workspace), "--socket", socketPath, "--model", "deepseek-v4-pro"],
      { env: { ...process.env, CLAUDE_PLUGIN_DATA: dataDir, DSH_BINARY: wrapper }, encoding: "utf8", timeout: 15_000 }
    );
    assert.notEqual(daemon.status, 0);
    assert.match(daemon.stderr, /Flash models only/);
    assert.equal(fs.existsSync(path.join(binDir, "runtime-argv.txt")), false, "the runtime never started");
  });
});

test("daemon startup: dead-owner socket is taken over, live-owner socket is refused", async () => {
  const dataDir = makeTempDir();
  const workspace = makeTempDir("ws-broker-sock-");
  const binDir = makeTempDir("bin-");
  const wrapper = writeFakeRuntimeWrapper(binDir);

  await withEnv({ CLAUDE_PLUGIN_DATA: dataDir, DSH_BINARY: wrapper }, async () => {
    const { socketPath, pidFile } = resolveBrokerPaths(workspace);
    const stateDir = resolveStateDir(workspace);
    const daemonArgs = [
      BROKER_SCRIPT,
      "serve",
      "--cwd",
      workspace,
      "--state-dir",
      stateDir,
      "--socket",
      socketPath,
      "--permission-mode",
      "read-only"
    ];
    const env = { ...process.env, CLAUDE_PLUGIN_DATA: dataDir, DSH_BINARY: wrapper };

    fs.mkdirSync(path.dirname(pidFile), { recursive: true });
    if (WINDOWS) {
      // A pipe vanishes with its owner, so a recorded pid proves nothing (it
      // may be reused): start anyway, and refuse only a daemon that answers.
      fs.writeFileSync(pidFile, `${process.pid}\n`);
      try {
        await ensureBroker(workspace, { permissionMode: "read-only" });
        const { pid } = await getBrokerStatus(workspace);
        const second = spawnSync(process.execPath, daemonArgs, { env, encoding: "utf8", timeout: 15_000 });
        assert.equal(second.status, 1);
        assert.match(second.stderr, /already running/);
        assert.equal((await getBrokerStatus(workspace)).pid, pid, "the live daemon keeps the pipe");
      } finally {
        await stopBroker(workspace);
      }
      return;
    }

    // Live foreign owner recorded: the daemon must refuse to take the socket.
    fs.writeFileSync(socketPath, "not-a-socket");
    fs.writeFileSync(pidFile, `${process.pid}\n`);
    const refused = spawnSync(process.execPath, daemonArgs, { env, encoding: "utf8", timeout: 15_000 });
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /refusing to take over/);
    assert.ok(fs.existsSync(socketPath), "a refused daemon must not remove the socket");

    // Dead owner recorded: the daemon may clean up and take over.
    fs.writeFileSync(pidFile, "99999999\n");
    try {
      await ensureBroker(workspace, { permissionMode: "read-only" });
      const status = await getBrokerStatus(workspace);
      assert.ok(status, "takeover of a dead owner's stale socket must succeed");
    } finally {
      await stopBroker(workspace);
    }
  });
});
