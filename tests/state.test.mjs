import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { makeTempDir, withEnv } from "./helpers.mjs";

import {
  claimJobTerminal,
  generateJobId,
  listJobs,
  patchJobIfActive,
  readStoredJob,
  removeJobsBySession,
  resolveJobsDir,
  resolveStateDir,
  upsertJob,
  writeJobFile
} from "../plugins/dsh/scripts/lib/state.mjs";
import { resolvePluginDataDir } from "../plugins/dsh/scripts/lib/plugin-data.mjs";
import { resolvePluginConfigFile } from "../plugins/dsh/scripts/lib/dsh.mjs";

const TESTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const HOOK = path.join(TESTS_DIR, "..", "plugins", "dsh", "scripts", "session-lifecycle-hook.mjs");

function makeJob(id, status = "running") {
  return {
    id,
    kind: "task",
    title: "Test",
    status,
    createdAt: new Date().toISOString()
  };
}

test("resolveStateDir scopes by workspace under CLAUDE_PLUGIN_DATA", async () => {
  const dataDir = makeTempDir();
  const workspaceA = makeTempDir("ws-a-");
  const workspaceB = makeTempDir("ws-b-");
  await withEnv({ CLAUDE_PLUGIN_DATA: dataDir }, () => {
    const dirA = resolveStateDir(workspaceA);
    const dirB = resolveStateDir(workspaceB);
    assert.ok(dirA.startsWith(path.join(dataDir, "state")));
    assert.notEqual(dirA, dirB);
    assert.equal(dirA, resolveStateDir(workspaceA), "stable across calls");
  });
});

test("DSH_CC_PLUGIN_DATA wins over a CLAUDE_PLUGIN_DATA another plugin exported", async () => {
  const dshData = makeTempDir("dsh-data-");
  const otherData = makeTempDir("codex-data-");
  const workspace = makeTempDir("ws-");
  await withEnv({ DSH_CC_PLUGIN_DATA: dshData, CLAUDE_PLUGIN_DATA: otherData }, () => {
    assert.equal(resolvePluginDataDir(), dshData);
    assert.ok(resolveStateDir(workspace).startsWith(path.join(dshData, "state")));
    assert.equal(resolvePluginConfigFile(), path.join(dshData, "config.json"));
  });
  await withEnv({ DSH_CC_PLUGIN_DATA: "  ", CLAUDE_PLUGIN_DATA: otherData }, () => {
    assert.equal(resolvePluginDataDir(), otherData, "falls back to CLAUDE_PLUGIN_DATA outside a session");
  });
  assert.equal(resolvePluginDataDir({}), null);
});

test("the SessionStart hook exports DSH_CC_PLUGIN_DATA and leaves the shared CLAUDE_PLUGIN_DATA alone", () => {
  const dir = makeTempDir();
  const envFile = path.join(dir, "env.sh");
  const dshData = path.join(dir, "dsh-shiva-tools");
  const result = spawnSync(process.execPath, [HOOK, "SessionStart"], {
    input: JSON.stringify({ session_id: "s-1", transcript_path: path.join(dir, "t.jsonl") }),
    encoding: "utf8",
    env: { ...process.env, CLAUDE_ENV_FILE: envFile, CLAUDE_PLUGIN_DATA: dshData },
    timeout: 15_000
  });
  assert.equal(result.status, 0, result.stderr);
  const exported = fs.readFileSync(envFile, "utf8");
  assert.ok(exported.includes(`export DSH_CC_PLUGIN_DATA='${dshData}'`), exported);
  assert.doesNotMatch(exported, /export CLAUDE_PLUGIN_DATA=/);
  assert.match(exported, /export DSH_CC_SESSION_ID='s-1'/);
});

test("upsertJob indexes newest first and job files round-trip", async () => {
  const dataDir = makeTempDir();
  const workspace = makeTempDir("ws-");
  await withEnv({ CLAUDE_PLUGIN_DATA: dataDir }, () => {
    const first = makeJob(generateJobId("run"));
    const second = makeJob(generateJobId("run"));
    upsertJob(workspace, first);
    upsertJob(workspace, second);
    const jobs = listJobs(workspace);
    assert.equal(jobs[0].id, second.id);
    assert.equal(jobs[1].id, first.id);

    writeJobFile(workspace, first.id, { ...first, request: { prompt: "hi" } });
    assert.equal(readStoredJob(workspace, first.id).request.prompt, "hi");
  });
});

test("claimJobTerminal lets exactly one claimant win", async () => {
  const dataDir = makeTempDir();
  const workspace = makeTempDir("ws-");
  await withEnv({ CLAUDE_PLUGIN_DATA: dataDir }, () => {
    const job = makeJob("run-claim1", "running");
    upsertJob(workspace, job);
    writeJobFile(workspace, job.id, job);

    const winner = claimJobTerminal(workspace, job.id, "completed", { result: { rendered: "done" } });
    assert.equal(winner.status, "completed");
    const loser = claimJobTerminal(workspace, job.id, "cancelled");
    assert.equal(loser, null);
    assert.equal(listJobs(workspace)[0].status, "completed");
  });
});

test("patchJobIfActive updates active jobs and leaves finished ones alone", async () => {
  const dataDir = makeTempDir();
  const workspace = makeTempDir("ws-");
  await withEnv({ CLAUDE_PLUGIN_DATA: dataDir }, () => {
    const job = makeJob("run-patch1", "running");
    upsertJob(workspace, job);
    writeJobFile(workspace, job.id, job);

    const patched = patchJobIfActive(workspace, job.id, { phase: "reviewing", agentPid: 4242 });
    assert.equal(patched.phase, "reviewing");
    assert.equal(patched.agentPid, 4242);

    claimJobTerminal(workspace, job.id, "completed");
    const after = patchJobIfActive(workspace, job.id, { phase: "zombie" });
    assert.equal(after.status, "completed");
    assert.notEqual(after.phase, "zombie");
  });
});

test("removeJobsBySession removes only that session's entries and files", async () => {
  const dataDir = makeTempDir();
  const workspace = makeTempDir("ws-");
  await withEnv({ CLAUDE_PLUGIN_DATA: dataDir }, () => {
    const jobsDir = resolveJobsDir(workspace);
    for (const [id, sessionId] of [
      ["run-a1", "session-a"],
      ["run-a2", "session-a"],
      ["run-b1", "session-b"]
    ]) {
      const job = { ...makeJob(id), sessionId };
      upsertJob(workspace, job);
      writeJobFile(workspace, id, job);
      fs.writeFileSync(path.join(jobsDir, `${id}.log`), "log\n");
    }

    const removed = removeJobsBySession(workspace, "session-a");
    assert.deepEqual(removed.map((job) => job.id).sort(), ["run-a1", "run-a2"]);
    assert.deepEqual(
      listJobs(workspace).map((job) => job.id),
      ["run-b1"]
    );
    for (const id of ["run-a1", "run-a2"]) {
      assert.equal(fs.existsSync(path.join(jobsDir, `${id}.json`)), false);
      assert.equal(fs.existsSync(path.join(jobsDir, `${id}.log`)), false);
    }
    assert.equal(fs.existsSync(path.join(jobsDir, "run-b1.json")), true);
    assert.equal(fs.existsSync(path.join(jobsDir, "run-b1.log")), true);
  });
});

test("the MAX_JOBS prune unlinks the pruned job's log too", async () => {
  const dataDir = makeTempDir();
  const workspace = makeTempDir("ws-");
  await withEnv({ CLAUDE_PLUGIN_DATA: dataDir }, () => {
    const jobsDir = resolveJobsDir(workspace);
    // MAX_JOBS is 50; the 51st upsert prunes the oldest.
    for (let index = 0; index <= 50; index += 1) {
      const job = makeJob(`run-prune${index}`);
      upsertJob(workspace, job);
      writeJobFile(workspace, job.id, job);
      fs.writeFileSync(path.join(jobsDir, `${job.id}.log`), "log\n");
    }
    assert.equal(listJobs(workspace).length, 50);
    assert.equal(fs.existsSync(path.join(jobsDir, "run-prune0.json")), false);
    assert.equal(fs.existsSync(path.join(jobsDir, "run-prune0.log")), false);
  });
});

test("removeJobsBySession does not drop a concurrent writer's jobs", async () => {
  const dataDir = makeTempDir();
  const workspace = makeTempDir("ws-race-");
  const writerCount = 30;
  await withEnv({ CLAUDE_PLUGIN_DATA: dataDir }, async () => {
    // Seed some session-A jobs for the remover to chew on.
    for (let index = 0; index < 5; index += 1) {
      upsertJob(workspace, { ...makeJob(`run-a${index}`), sessionId: "session-a" });
    }

    const writer = spawn(
      process.execPath,
      [path.join(TESTS_DIR, "session-cleanup-writer.mjs"), workspace, String(writerCount)],
      { env: { ...process.env, CLAUDE_PLUGIN_DATA: dataDir }, stdio: ["ignore", "pipe", "inherit"] }
    );
    const writerDone = new Promise((resolve, reject) => {
      writer.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`writer exited ${code}`))));
      writer.on("error", reject);
    });

    // Race the SessionEnd-style removal against the live writer.
    while (writer.exitCode === null) {
      removeJobsBySession(workspace, "session-a");
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    await writerDone;

    const survivors = listJobs(workspace).filter((job) => job.sessionId === "session-b");
    assert.equal(survivors.length, writerCount, "no concurrent writer job may be lost to the cleanup");
  });
});

test("a state lock left by a killed process is reclaimed, a live one is not", async () => {
  const dataDir = makeTempDir();
  const workspace = makeTempDir("ws-lock-");
  await withEnv({ CLAUDE_PLUGIN_DATA: dataDir }, () => {
    upsertJob(workspace, makeJob("run-lock0"));
    const lock = path.join(resolveStateDir(workspace), "state.json.lock");
    const deadPid = spawnSync(process.execPath, ["-e", ""]).pid;

    fs.writeFileSync(lock, `${deadPid} token`);
    upsertJob(workspace, makeJob("run-lock1"));
    assert.equal(fs.existsSync(lock), false, "released after use");

    // Killed before it wrote its pid: only the age tells.
    fs.writeFileSync(lock, "");
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(lock, old, old);
    upsertJob(workspace, makeJob("run-lock2"));
    assert.equal(listJobs(workspace).length, 3);

    fs.writeFileSync(lock, `${process.pid} token`);
    assert.throws(() => upsertJob(workspace, makeJob("run-lock3")), /Timed out acquiring state lock/);
    assert.equal(fs.readFileSync(lock, "utf8"), `${process.pid} token`);
  });
});

test("state files live inside the temp data dir only", async () => {
  const dataDir = makeTempDir();
  const workspace = makeTempDir("ws-");
  await withEnv({ CLAUDE_PLUGIN_DATA: dataDir }, () => {
    upsertJob(workspace, makeJob("run-loc1"));
    const stateDir = resolveStateDir(workspace);
    assert.ok(fs.existsSync(path.join(stateDir, "state.json")));
    assert.ok(stateDir.startsWith(dataDir));
  });
});
