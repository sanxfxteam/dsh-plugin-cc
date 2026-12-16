import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import net from "node:net";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { makeTempDir, withEnv, writeLauncher } from "./helpers.mjs";

import {
  BROKER_STALE_SESSION_RPC_CODE,
  brokerRequest,
  ensureBroker,
  getBrokerStatus,
  resolveBrokerPaths,
  stopBroker
} from "../plugins/dsh/scripts/lib/broker-client.mjs";
import { listJobs, upsertJob } from "../plugins/dsh/scripts/lib/state.mjs";

const TESTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const BRIDGE = path.join(TESTS_DIR, "..", "plugins", "dsh", "scripts", "dsh-bridge.mjs");

function writeFakeRuntimeWrapper(dir) {
  return writeLauncher(dir, "dsh", path.join(TESTS_DIR, "fake-sdk-runtime.mjs"));
}

test("resume lifecycle: continuity while live, explicit refusal once the broker or runtime is gone", async () => {
  const dataDir = makeTempDir();
  const workspace = makeTempDir("ws-resume-");
  const binDir = makeTempDir("bin-");
  const wrapper = writeFakeRuntimeWrapper(binDir);
  const env = { ...process.env, CLAUDE_PLUGIN_DATA: dataDir, DSH_BINARY: wrapper };
  const runBridge = (args) => spawnSync(process.execPath, [BRIDGE, ...args], { encoding: "utf8", env, timeout: 30_000 });

  await withEnv({ CLAUDE_PLUGIN_DATA: dataDir, DSH_BINARY: wrapper }, async () => {
    try {
      // Turn 1: a fresh session records id + runtime generation on the job.
      const first = runBridge(["run", "hello", "--session", "--cwd", workspace]);
      assert.equal(first.status, 0, first.stderr);
      assert.match(first.stdout, /turn 1: hello/);
      // The footer reports the mode the broker actually composed (standard
      // default here), not this request's resolution.
      assert.match(first.stdout, /agent mode: standard · sandbox: read-only/);
      const firstJob = listJobs(workspace)[0];
      assert.equal(firstJob.status, "completed");
      assert.ok(firstJob.dshSessionId, "completed session run records its session id");
      assert.ok(firstJob.dshSessionGeneration, "completed session run records the runtime generation");
      assert.equal(firstJob.result?.payload?.agentMode, "standard", "the terminal record carries the broker's agent mode");

      // Resume continues the same in-memory session (turn 2, not turn 1).
      const second = runBridge(["run", "again", "--resume", "--cwd", workspace]);
      assert.equal(second.status, 0, second.stderr);
      assert.match(second.stdout, /turn 2: again/);

      // A killed run stays recorded as running; it must not block resuming.
      const deadPid = spawnSync(process.execPath, ["-e", ""]).pid;
      upsertJob(workspace, { id: "run-killed", jobClass: "task", status: "running", pid: deadPid, createdAt: new Date().toISOString() });
      const pastKilled = runBridge(["run", "still there", "--resume-last", "--cwd", workspace]);
      assert.equal(pastKilled.status, 0, pastKilled.stderr);
      assert.match(pastKilled.stdout, /turn 3: still there/);

      // Broker gone: resume must refuse loudly, never silently start fresh.
      assert.equal(await stopBroker(workspace), true);
      const afterStop = runBridge(["run", "more", "--resume", "--cwd", workspace]);
      assert.equal(afterStop.status, 1);
      assert.match(afterStop.stderr, /no live broker holds it/);
      assert.doesNotMatch(afterStop.stdout, /turn 1/, "a refused resume must not run a fresh session");

      // run-resume-candidate must stop suggesting the dead session too.
      const candidate = runBridge(["run-resume-candidate", "--json", "--cwd", workspace]);
      assert.equal(candidate.status, 0, candidate.stderr);
      const parsed = JSON.parse(candidate.stdout);
      assert.equal(parsed.available, false);
      assert.match(parsed.detail, /no longer live/);

      // A fresh broker (new daemon, no runtime yet) is a different world:
      // the recorded generation cannot match, so resume still refuses.
      await ensureBroker(workspace, { permissionMode: "read-only" });
      const afterRestart = runBridge(["run", "more", "--resume", "--cwd", workspace]);
      assert.equal(afterRestart.status, 1);
      assert.match(afterRestart.stderr, /runtime restarted/);
      assert.doesNotMatch(afterRestart.stdout, /turn 1/);
    } finally {
      await stopBroker(workspace);
    }
  });
});

test("--timeout-ms is validated and forwarded to the broker", async () => {
  const dataDir = makeTempDir();
  const workspace = makeTempDir("ws-timeout-");
  const binDir = makeTempDir("bin-");
  const wrapper = writeFakeRuntimeWrapper(binDir);
  const env = { ...process.env, CLAUDE_PLUGIN_DATA: dataDir, DSH_BINARY: wrapper };
  const runBridge = (args) => spawnSync(process.execPath, [BRIDGE, ...args], { encoding: "utf8", env, timeout: 30_000 });

  await withEnv({ CLAUDE_PLUGIN_DATA: dataDir, DSH_BINARY: wrapper }, async () => {
    try {
      const invalid = runBridge(["run", "x", "--session", "--timeout-ms", "abc", "--cwd", workspace]);
      assert.equal(invalid.status, 1);
      assert.match(invalid.stderr, /Invalid --timeout-ms/);

      // The broker-side timeout wording proves the value crossed the socket:
      // a client-side timeout renders as "broker request run timed out".
      const timedOut = runBridge(["run", "hang forever", "--session", "--timeout-ms", "400", "--cwd", workspace]);
      assert.equal(timedOut.status, 1);
      assert.match(timedOut.stdout, /timed out after 400ms.*runtime keeps working/);

      const status = await getBrokerStatus(workspace);
      assert.equal(status?.busy, false, "the broker must not stay busy past the forwarded deadline");
    } finally {
      await stopBroker(workspace);
    }
  });
});

test("broker rejects a run whose expectedGeneration is not the live one", async () => {
  const dataDir = makeTempDir();
  const workspace = makeTempDir("ws-resume-rpc-");
  const binDir = makeTempDir("bin-");
  const wrapper = writeFakeRuntimeWrapper(binDir);

  await withEnv({ CLAUDE_PLUGIN_DATA: dataDir, DSH_BINARY: wrapper }, async () => {
    try {
      const socketPath = await ensureBroker(workspace, { permissionMode: "read-only" });
      await assert.rejects(
        brokerRequest(socketPath, "run", { sessionId: "cc-x", prompt: "hi", expectedGeneration: "bogus" }, { timeoutMs: 5000 }),
        (error) => error.rpcCode === BROKER_STALE_SESSION_RPC_CODE
      );
    } finally {
      await stopBroker(workspace);
    }
  });
});

test("a live broker an older version started with Pro is refused on a new session and on a resume", async () => {
  const dataDir = makeTempDir();
  const workspace = makeTempDir("ws-pro-broker-");
  const binDir = makeTempDir("bin-");
  const wrapper = writeFakeRuntimeWrapper(binDir);
  const env = { ...process.env, CLAUDE_PLUGIN_DATA: dataDir, DSH_BINARY: wrapper };
  // Async: the stub broker below lives in this process and must keep answering.
  const runBridge = (args) =>
    new Promise((resolve) => {
      const child = spawn(process.execPath, [BRIDGE, ...args], { env });
      let output = "";
      child.stdout.on("data", (chunk) => (output += chunk));
      child.stderr.on("data", (chunk) => (output += chunk));
      child.on("close", (status) => resolve({ status, output }));
    });

  await withEnv({ CLAUDE_PLUGIN_DATA: dataDir, DSH_BINARY: wrapper }, async () => {
    // A stand-in for a 2.4.0 broker: answers status with model deepseek-v4-pro, fails any run.
    const { socketPath, pidFile } = resolveBrokerPaths(workspace);
    fs.mkdirSync(path.dirname(pidFile), { recursive: true });
    fs.writeFileSync(pidFile, `${process.pid}\n`);
    const runs = [];
    const server = net.createServer((socket) => {
      socket.setEncoding("utf8");
      socket.on("data", (chunk) => {
        const { id, method } = JSON.parse(chunk.split("\n")[0]);
        if (method === "run") {
          runs.push(method);
        }
        const result = { model: "deepseek-v4-pro", mode: "standard", generation: "gen-1", permissionMode: "read-only", runtimeAlive: true, busy: false };
        socket.end(`${JSON.stringify(method === "status" ? { id, result } : { id, error: { code: -1, message: "stub" } })}\n`);
      });
    });
    await new Promise((resolve) => server.listen(socketPath, resolve));
    try {
      await assert.rejects(() => ensureBroker(workspace, { permissionMode: "read-only" }), /runs model deepseek-v4-pro.*\/dsh:stop --broker/s);

      const fresh = await runBridge(["run", "hello", "--session", "--cwd", workspace]);
      assert.notEqual(fresh.status, 0);
      assert.match(fresh.output, /runs model deepseek-v4-pro/);

      upsertJob(workspace, {
        id: "run-old",
        jobClass: "task",
        kind: "task",
        status: "completed",
        dshSessionId: "cc-old",
        dshSessionGeneration: "gen-1",
        createdAt: new Date().toISOString(),
        completedAt: new Date().toISOString()
      });
      const resumed = await runBridge(["run", "again", "--resume", "--cwd", workspace]);
      assert.notEqual(resumed.status, 0);
      assert.match(resumed.output, /runs model deepseek-v4-pro/);
      assert.deepEqual(runs, [], "no turn reached the Pro broker");
    } finally {
      await new Promise((resolve) => server.close(resolve));
      fs.rmSync(pidFile, { force: true });
    }
  });
});
