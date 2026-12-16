import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import zlib from "node:zlib";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { makeTempDir, withEnv } from "./helpers.mjs";

import { resolveTailJob } from "../plugins/dsh/scripts/lib/job-control.mjs";
import {
  followRun,
  mainArgument,
  redactSecrets,
  resolveRunSession,
  SessionFileReader,
  sessionFolderName,
  tailRun,
  zstdFrameLength
} from "../plugins/dsh/scripts/lib/session-log.mjs";
import { upsertJob, writeJobFile } from "../plugins/dsh/scripts/lib/state.mjs";

const TESTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const BRIDGE = path.join(TESTS_DIR, "..", "plugins", "dsh", "scripts", "dsh-bridge.mjs");
// Node 20 (still in the CI matrix) has no zstd in zlib; the plugin needs 22.19.
const NO_ZSTD = typeof zlib.zstdCompressSync !== "function" && "this Node has no zstd in zlib";

const T0 = Date.parse("2026-12-15T10:00:00.000Z");
const iso = (ms) => new Date(ms).toISOString();
const frame = (text) => zlib.zstdCompressSync(Buffer.from(text, "utf8"));
const line = (record) => `${JSON.stringify(record)}\n`;

/** Write a session log, one zstd frame per record; `partial` appends half of one more frame. */
function writeSession(root, cwd, id, records, { partial = null, folder = sessionFolderName(cwd) } = {}) {
  const dir = path.join(root, folder, id);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "session.jsonl.zstd");
  const parts = records.map((record) => frame(line(record)));
  if (partial) {
    const tail = frame(line(partial));
    parts.push(tail.subarray(0, Math.floor(tail.length / 2)));
  }
  fs.writeFileSync(file, Buffer.concat(parts));
  return file;
}

function header(id, cwd, createdAt) {
  return { type: "session", version: 0, id, createdAt, cwd, delegationDepth: 0 };
}

function userMessage(text, time) {
  return { type: "user/message", seq: 1, time, data: { content: [{ type: "text", text }], source: { kind: "user" }, role: "user" } };
}

function toolCall(callId, name, args, step, time) {
  return { type: "tool/call", time, data: { turn: 1, step, callId, name, arguments: JSON.stringify(args) } };
}

function toolResult(callId, step, time, { isError = false, text = "done" } = {}) {
  return {
    type: "tool/result",
    time,
    data: {
      turn: 1,
      step,
      message: { source: { kind: "tool", callId }, content: [{ type: "tool-result", toolCallId: callId, content: [{ type: "text", text }], isError }] }
    }
  };
}

function chunks(type, step, index, texts, time0) {
  return { type, time0, data: { turn: 1, step, index, texts } };
}

function answer(text, step, time) {
  return { type: "assistant/message", time, data: { turn: 1, step, message: { role: "assistant", content: [{ type: "text", text }] } } };
}

/** A two-step headless session; `finished` adds the answer and turn end. */
function sessionRecords(id, cwd, createdAt, prompt, { finished = true } = {}) {
  const records = [
    header(id, cwd, createdAt),
    { type: "turn/start", time: createdAt + 1, data: { turn: 1 } },
    { type: "step/start", time: createdAt + 2, data: { turn: 1, step: 1 } },
    userMessage(prompt, createdAt + 3),
    chunks("reasoning-chunks", 1, 0, ["Let", " me", " read", " the"], createdAt + 4),
    chunks("reasoning-chunks", 1, 0, [" plan", " first."], createdAt + 5),
    toolCall("c1", "read", { file_path: "docs/Plan.md" }, 1, createdAt + 6),
    toolResult("c1", 1, createdAt + 7),
    toolCall("c2", "grep", { pattern: "Respawn", path: "Script" }, 1, createdAt + 8),
    toolResult("c2", 1, createdAt + 9, { isError: true, text: "Error: grep failed\nmore" }),
    { type: "step/start", time: createdAt + 10, data: { turn: 1, step: 2 } },
    chunks("reasoning-chunks", 2, 0, ["Now", " write", " the", " answer."], createdAt + 11),
    toolCall("c3", "bash", { command: "curl -H 'Authorization: Bearer abcdefghijklmnop1234' https://x" }, 2, createdAt + 12)
  ];
  if (finished) {
    records.push(
      toolResult("c3", 2, createdAt + 13),
      chunks("text-chunks", 2, 1, ["All", " done."], createdAt + 14),
      answer("All done. Key was sk-abcdefghijklmnopqrstuvwx.", 2, createdAt + 15),
      { type: "turn/end", time: createdAt + 16, data: { turn: 1, reason: { kind: "completed" } } }
    );
  }
  return records;
}

function makeJob(id, extra = {}) {
  return { id, kind: "task", jobClass: "task", kindLabel: "Delegate", title: "DSH Delegate", status: "completed", createdAt: iso(T0), ...extra };
}

test("zstdFrameLength walks frame headers and reports a partial frame as 0", { skip: NO_ZSTD }, () => {
  const one = frame('{"a":1}\n');
  const two = frame('{"b":2}\n');
  const buf = Buffer.concat([one, two]);
  assert.equal(zstdFrameLength(buf, 0), one.length);
  assert.equal(zstdFrameLength(buf, one.length), two.length);
  assert.equal(zstdFrameLength(buf.subarray(0, one.length + 3), one.length), 0);
  assert.equal(zstdFrameLength(Buffer.from("not a frame"), 0), -1);
});

test("SessionFileReader skips a half-written last frame and reads it once complete", { skip: NO_ZSTD }, () => {
  const dir = makeTempDir();
  const file = path.join(dir, "session.jsonl.zstd");
  const third = frame(line({ type: "c" }));
  // A record split over two frames, then a frame still being written.
  fs.writeFileSync(file, Buffer.concat([frame(line({ type: "a" })), frame('{"type":'), frame('"b"}\n'), third.subarray(0, 5)]));
  const reader = new SessionFileReader(file);
  assert.deepEqual(reader.readNew().map((record) => record.type), ["a", "b"]);
  fs.appendFileSync(file, third.subarray(5));
  assert.deepEqual(reader.readNew().map((record) => record.type), ["c"]);
  assert.deepEqual(reader.readNew(), []);
});

test("resolveRunSession pairs close headless runs with their own sessions by prompt", { skip: NO_ZSTD }, () => {
  const root = makeTempDir("dsh-sessions-");
  const ws = makeTempDir("ws-");
  const first = makeJob("run-aaaa1111", { createdAt: iso(T0), finishedAt: iso(T0 + 60_000), request: { prompt: "# Task: first task with enough words to probe" } });
  const second = makeJob("run-bbbb2222", { createdAt: iso(T0 + 1000), finishedAt: iso(T0 + 60_000), request: { prompt: "# Task: second task with enough words to probe" } });
  // The second run's session starts first: time alone would swap them.
  writeSession(root, ws, "session-2", sessionRecords("session-2", ws, T0 + 3000, second.request.prompt));
  writeSession(root, ws, "session-1", sessionRecords("session-1", ws, T0 + 4000, first.request.prompt));
  const jobs = [first, second];
  const a = resolveRunSession({ job: first, jobs, workspaceRoot: ws, sessionsRoot: root });
  const b = resolveRunSession({ job: second, jobs, workspaceRoot: ws, sessionsRoot: root });
  assert.equal(a.sessionId, "session-1");
  assert.equal(a.link, "prompt");
  assert.equal(b.sessionId, "session-2");

  // No stored prompt: by time, and said so.
  const bare = makeJob("run-cccc3333", { createdAt: iso(T0 + 600_000), finishedAt: iso(T0 + 700_000) });
  writeSession(root, ws, "session-3", sessionRecords("session-3", ws, T0 + 605_000, "anything"), { folder: "--other-name--" });
  const c = resolveRunSession({ job: bare, jobs: [...jobs, bare], workspaceRoot: ws, sessionsRoot: root });
  assert.equal(c.sessionId, "session-3");
  assert.equal(c.link, "time");
});

test("resolveRunSession links a broker run by its session id and keeps only its turn", { skip: NO_ZSTD }, () => {
  const root = makeTempDir("dsh-sessions-");
  const ws = makeTempDir("ws-");
  writeSession(root, ws, "cc-1234", sessionRecords("cc-1234", ws, T0, "hello"));
  const job = makeJob("run-dddd4444", { dshSessionId: "cc-1234", createdAt: iso(T0 + 5), finishedAt: iso(T0 + 20) });
  const found = resolveRunSession({ job, workspaceRoot: ws, sessionsRoot: root });
  assert.equal(found.link, "session-id");
  assert.equal(found.fromTime, T0 + 5 - 1000);
  assert.equal(found.toTime, T0 + 20 + 1000);
  assert.throws(
    () => resolveRunSession({ job: { ...job, dshSessionId: "cc-missing" }, workspaceRoot: ws, sessionsRoot: root }),
    /No dsh session log found for run run-dddd4444/
  );
});

test("resolveRunSession says clearly when no session matches", { skip: NO_ZSTD }, () => {
  const root = makeTempDir("dsh-sessions-");
  const ws = makeTempDir("ws-");
  writeSession(root, ws, "session-old", sessionRecords("session-old", ws, T0 - 3_600_000, "old"));
  const done = makeJob("run-eeee5555", { finishedAt: iso(T0 + 60_000) });
  assert.throws(() => resolveRunSession({ job: done, workspaceRoot: ws, sessionsRoot: root }), /No dsh session matches run run-eeee5555: none was created/);
  const live = makeJob("run-ffff6666", { status: "running" });
  assert.throws(() => resolveRunSession({ job: live, workspaceRoot: ws, sessionsRoot: root, now: T0 + 1000 }), /yet: dsh may still be starting/);
});

test("tailRun summarizes tool calls, stitched thinking and the final answer, redacted", { skip: NO_ZSTD }, () => {
  const root = makeTempDir("dsh-sessions-");
  const ws = makeTempDir("ws-");
  const prompt = "# Task: summarize this run for the tail test";
  writeSession(root, ws, "session-1", sessionRecords("session-1", ws, T0 + 2000, prompt), { partial: chunks("reasoning-chunks", 3, 0, ["half"], T0 + 9999) });
  const job = makeJob("run-1111aaaa", { finishedAt: iso(T0 + 30_000), request: { prompt } });
  const { payload, rendered } = tailRun({ job, jobs: [job], workspaceRoot: ws, sessionsRoot: root, lines: 2 });

  assert.equal(payload.finished, true);
  assert.equal(payload.stepCount, 2);
  assert.equal(payload.toolCallCount, 3);
  assert.equal(payload.failedToolCalls, 1);
  assert.deepEqual(
    payload.toolCalls.map((call) => [call.name, call.status]),
    [["grep", "error"], ["bash", "ok"]]
  );
  assert.equal(payload.toolCalls[0].argument, "Respawn in Script");
  assert.equal(payload.toolCalls[0].error, "Error: grep failed");
  assert.deepEqual(payload.text.map((block) => block.text), ["Let me read the plan first.", "Now write the answer."]);
  assert.match(payload.finalAnswer, /^All done\./);

  assert.match(rendered, /DSH Delegate — run-1111aaaa · completed/);
  assert.match(rendered, /matched by start time and prompt/);
  assert.match(rendered, /✗ grep +Respawn in Script {2}— Error: grep failed/);
  assert.match(rendered, /\[thinking · step 2\]\nNow write the answer\./);
  assert.match(rendered, /Final answer:\nAll done\./);
  assert.doesNotMatch(rendered, /half/);

  for (const text of [rendered, JSON.stringify(payload)]) {
    assert.doesNotMatch(text, /abcdefghijklmnop1234/);
    assert.doesNotMatch(text, /sk-abcdefghijklmnopqrstuvwx/);
    assert.match(text, /\[redacted\]/);
  }
});

test("tailRun on a live run shows the current thinking and no answer; --no-reasoning hides it", { skip: NO_ZSTD }, () => {
  const root = makeTempDir("dsh-sessions-");
  const ws = makeTempDir("ws-");
  const prompt = "# Task: a run that is still working on it";
  writeSession(root, ws, "session-1", sessionRecords("session-1", ws, T0 + 2000, prompt, { finished: false }));
  const job = makeJob("run-2222bbbb", { status: "queued", request: { prompt } });
  const live = tailRun({ job, jobs: [job], workspaceRoot: ws, sessionsRoot: root, now: T0 + 62_000 });
  assert.equal(live.payload.job.status, "running");
  assert.equal(live.payload.finished, false);
  assert.equal(live.payload.finalAnswer, null);
  assert.equal(live.payload.toolCalls.at(-1).status, "running");
  assert.match(live.rendered, /elapsed 1m 00s/);
  assert.match(live.rendered, /Now:\n\[thinking · step 1\]/);
  const quiet = tailRun({ job, jobs: [job], workspaceRoot: ws, sessionsRoot: root, reasoning: "off", now: T0 + 62_000 });
  assert.deepEqual(quiet.payload.text, []);
});

test("tailRun names the missing zstd support", () => {
  assert.throws(() => tailRun({ job: makeJob("run-3333cccc"), zlibImpl: {} }), /needs zstd in Node's zlib \(Node 22\.15 or later\)/);
});

test("followRun prints only what is new and stops when the run ends", { skip: NO_ZSTD }, async () => {
  const root = makeTempDir("dsh-sessions-");
  const ws = makeTempDir("ws-");
  const prompt = "# Task: a run followed until it ends";
  const all = sessionRecords("session-1", ws, T0 + 2000, prompt);
  const split = all.findIndex((record) => record.type === "step/start" && record.data.step === 2);
  const file = writeSession(root, ws, "session-1", all.slice(0, split));
  let job = makeJob("run-4444dddd", { status: "running", request: { prompt } });
  let polls = 0;
  const sleep = async () => {
    polls += 1;
    if (polls === 1) {
      fs.appendFileSync(file, Buffer.concat(all.slice(split).map((record) => frame(line(record)))));
    } else if (polls === 2) {
      job = { ...job, status: "completed", finishedAt: iso(T0 + 30_000) };
    }
  };
  let out = "";
  const result = await followRun({
    job,
    jobs: [job],
    workspaceRoot: ws,
    sessionsRoot: root,
    getJob: () => job,
    write: (text) => {
      out += text;
    },
    sleep,
    now: () => T0 + 20_000
  });
  assert.deepEqual(result, { ended: true, reason: "completed" });
  assert.equal(polls, 2);
  const [summary, followed] = out.split("— following");
  assert.match(summary, /✗ grep/);
  assert.doesNotMatch(followed, /grep/);
  assert.match(followed, /\[thinking · step 2\]\nNow write the answer\./);
  assert.match(followed, /✓ bash +curl -H 'Authorization: \[redacted\]' https:\/\/x/);
  assert.match(followed, /— run completed after .*, 3 tool calls —\nFinal answer:\nAll done\./);
});

test("followRun waits for a session to start and ends when the record disappears", { skip: NO_ZSTD }, async () => {
  const root = makeTempDir("dsh-sessions-");
  const ws = makeTempDir("ws-");
  const prompt = "# Task: a run whose session is not there yet";
  const job = makeJob("run-5555eeee", { status: "queued", request: { prompt } });
  let polls = 0;
  let record = job;
  let out = "";
  const result = await followRun({
    job,
    jobs: [job],
    workspaceRoot: ws,
    sessionsRoot: root,
    json: true,
    getJob: () => record,
    write: (text) => {
      out += text;
    },
    sleep: async () => {
      polls += 1;
      if (polls === 1) {
        writeSession(root, ws, "session-1", sessionRecords("session-1", ws, T0 + 2000, prompt, { finished: false }));
      } else {
        record = null;
      }
    },
    now: () => T0 + 10_000
  });
  assert.equal(result.ended, true);
  const events = out.trim().split("\n").map((text) => JSON.parse(text).event);
  assert.deepEqual([events[0], events[1], events.at(-1)], ["waiting", "summary", "end"]);
});

test("redactSecrets masks keys and Authorization headers but keeps ordinary text", () => {
  assert.equal(redactSecrets("Authorization: Bearer abc.def-123456"), "Authorization: [redacted]");
  assert.equal(redactSecrets('{"authorization":"Basic dXNlcjpwYXNz"}'), '{"authorization":"[redacted]"}');
  assert.equal(redactSecrets("DEEPSEEK_API_KEY=sk-0123456789abcdefABCDEF"), "DEEPSEEK_API_KEY=[redacted]");
  assert.equal(redactSecrets("token ghp_0123456789abcdefghijABCDEFGHIJ"), "token [redacted]");
  assert.equal(redactSecrets("maxTokens: 256000, read the token docs"), "maxTokens: 256000, read the token docs");
});

test("mainArgument picks the path, pattern or command", () => {
  assert.equal(mainArgument('{"file_path":"a/b.md","offset":3}'), "a/b.md");
  assert.equal(mainArgument('{"path":"Script","pattern":"Foo","include":"*.as"}'), "Foo in Script (*.as)");
  assert.equal(mainArgument('{"command":"git status"}'), "git status");
  assert.equal(mainArgument('{"file_path": "C:\\\\x'), '{"file_path": "C:\\\\x');
});

test("resolveTailJob picks the newest active run, else the newest", async () => {
  const dataDir = makeTempDir();
  const ws = makeTempDir("ws-");
  await withEnv({ CLAUDE_PLUGIN_DATA: dataDir }, () => {
    const seed = (job) => {
      upsertJob(ws, job);
      writeJobFile(ws, job.id, job);
    };
    seed(makeJob("run-old00001", { createdAt: iso(T0) }));
    seed(makeJob("run-live0001", { status: "running", bridgePid: process.pid, createdAt: iso(T0 + 1000) }));
    seed(makeJob("run-new00001", { createdAt: iso(T0 + 2000), request: { prompt: "stored only in the job file" } }));
    assert.equal(resolveTailJob(ws, null).job.id, "run-live0001");
    const byPrefix = resolveTailJob(ws, "run-new");
    assert.equal(byPrefix.job.request.prompt, "stored only in the job file");
    assert.throws(() => resolveTailJob(ws, "run-nope"), /No run found matching "run-nope"/);
  });
});

test("bridge tail prints the summary, --json, and --follow exits on a finished run", { skip: NO_ZSTD }, async () => {
  const dataDir = makeTempDir();
  const dshHome = makeTempDir("dsh-home-");
  const ws = makeTempDir("ws-");
  const prompt = "# Task: the bridge end-to-end tail test";
  writeSession(path.join(dshHome, "sessions"), ws, "session-1", sessionRecords("session-1", ws, T0 + 2000, prompt));
  await withEnv({ CLAUDE_PLUGIN_DATA: dataDir }, () => {
    const job = makeJob("run-6666ffff", { finishedAt: iso(T0 + 30_000), workspaceRoot: ws, request: { prompt } });
    upsertJob(ws, job);
    writeJobFile(ws, job.id, job);
  });
  const env = { ...process.env, CLAUDE_PLUGIN_DATA: dataDir, DSH_HOME: dshHome };
  const run = (args) => spawnSync(process.execPath, [BRIDGE, "tail", ...args, "--cwd", ws], { encoding: "utf8", env, timeout: 30_000 });

  const plain = run(["run-6666"]);
  assert.equal(plain.status, 0, plain.stderr);
  assert.match(plain.stdout, /run-6666ffff · completed/);
  assert.match(plain.stdout, /Final answer:\nAll done\./);

  const json = run(["--json", "--lines", "1"]);
  assert.equal(json.status, 0, json.stderr);
  const payload = JSON.parse(json.stdout);
  assert.equal(payload.session.id, "session-1");
  assert.equal(payload.toolCalls.length, 1);

  const follow = run(["--follow", "--interval", "0.05"]);
  assert.equal(follow.status, 0, follow.stderr);
  assert.match(follow.stdout, /Run finished \(completed/);
});

test("the docs that start background runs start a read-only tail --follow for /tasks", () => {
  const plugin = path.join(TESTS_DIR, "..", "plugins", "dsh");
  for (const relative of ["commands/run.md", "commands/review.md", "commands/delegate.md", "agents/dsh-delegate.md", "skills/dsh-delegate-runtime/SKILL.md"]) {
    const text = fs.readFileSync(path.join(plugin, relative), "utf8");
    assert.match(text, /tail <run-id> --follow --no-reasoning/, `${relative} starts the follow`);
    assert.match(text, /run_in_background/, `${relative} starts it in the background`);
    assert.match(text, /dsh <run-id> log/, `${relative} names the task after the run`);
  }
  assert.match(fs.readFileSync(path.join(plugin, "agents", "dsh-delegate.md"), "utf8"), /^color: \w+$/m);
  assert.match(fs.readFileSync(path.join(TESTS_DIR, "..", "README.md"), "utf8"), /watch a running dsh job in `\/tasks` \(Enter opens it\)/i);
});
