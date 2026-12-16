/**
 * Read a dsh session log (`$DSH_HOME/sessions/--<cwd>--/<session>/session.jsonl.zstd`)
 * for `tail`: a run's tool calls, its latest thinking or text, and its answer.
 *
 * The file is a stream of small zstd frames, one or more JSONL records each,
 * appended while dsh runs. Frames are walked by their headers (not by searching
 * for the magic number, which can occur inside compressed data), and a frame
 * still being written is left for the next read.
 *
 * Linking a bridge run to its dsh session:
 * - broker runs (`--session`, `--resume`, import) record `dshSessionId`, which
 *   is the session folder name (`cc-<uuid>`): an exact link. A resumed session
 *   holds earlier turns too, so only records from the run's start are read.
 * - one-shot headless runs record no session id (dsh does not print it). Their
 *   session is the one dsh created in the run's workspace within seconds of the
 *   run's start, confirmed by its first user message containing the run's
 *   stored prompt (or review focus). Without a stored prompt the match is by
 *   time only, and the output says so.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import zlib from "node:zlib";

const ZSTD_MAGIC = 0xfd2fb528;
const SKIPPABLE_MAGIC_MASK = 0xfffffff0;
const SKIPPABLE_MAGIC = 0x184d2a50;
const MAGIC_BYTES = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

/** A headless session starts this long after its run record at most (observed: 3-22 s). */
export const SESSION_START_WINDOW_MS = 10 * 60_000;
/** Clock slack between the run record and the session header. */
const SESSION_START_SLACK_MS = 5_000;
const HEAD_CHUNK_BYTES = 256 * 1024;
const HEAD_MAX_BYTES = 8 * 1024 * 1024;
const PROMPT_PROBE_CHARS = 200;
const MIN_PROMPT_PROBE_CHARS = 20;
const MAX_KEPT_BLOCKS = 64;

export const DEFAULT_TAIL_LINES = 10;
export const DEFAULT_TEXT_CHARS = 800;
export const MORE_TEXT_CHARS = 4000;

const TERMINAL_STATUSES = new Set(["completed", "failed", "cancelled", "stale"]);

// ─── zstd frames ─────────────────────────────────────────────────────────────

/** The zstd decompressor of this Node, or a clear error when its zlib has none. */
export function zstdDecompressor(zlibImpl = zlib) {
  if (typeof zlibImpl.zstdDecompressSync !== "function") {
    throw new Error(
      `Reading dsh session logs needs zstd in Node's zlib (Node 22.15 or later); this Node (${process.version}) has none. Update Node: the plugin needs 22.19 or later.`
    );
  }
  return (frame) => zlibImpl.zstdDecompressSync(frame);
}

/**
 * Byte length of the frame starting at `offset`: 0 when the buffer ends inside
 * it (still being written), -1 when no zstd or skippable frame starts there.
 */
export function zstdFrameLength(buf, offset) {
  if (offset + 4 > buf.length) {
    return 0;
  }
  const magic = buf.readUInt32LE(offset);
  if (((magic & SKIPPABLE_MAGIC_MASK) >>> 0) === SKIPPABLE_MAGIC) {
    if (offset + 8 > buf.length) {
      return 0;
    }
    const length = 8 + buf.readUInt32LE(offset + 4);
    return offset + length <= buf.length ? length : 0;
  }
  if (magic !== ZSTD_MAGIC) {
    return -1;
  }
  let pos = offset + 4;
  if (pos >= buf.length) {
    return 0;
  }
  const descriptor = buf[pos];
  pos += 1;
  if (descriptor & 0x08) {
    return -1; // reserved bit
  }
  const fcsFlag = descriptor >> 6;
  const singleSegment = (descriptor >> 5) & 1;
  const hasChecksum = (descriptor >> 2) & 1;
  pos += singleSegment ? 0 : 1; // window descriptor
  pos += [0, 1, 2, 4][descriptor & 3]; // dictionary id
  pos += fcsFlag === 0 ? singleSegment : [0, 2, 4, 8][fcsFlag]; // frame content size
  for (;;) {
    if (pos + 3 > buf.length) {
      return 0;
    }
    const header = buf[pos] | (buf[pos + 1] << 8) | (buf[pos + 2] << 16);
    const last = header & 1;
    const type = (header >> 1) & 3;
    if (type === 3) {
      return -1; // reserved block type
    }
    pos += 3 + (type === 1 ? 1 : header >>> 3);
    if (pos > buf.length) {
      return 0;
    }
    if (last) {
      break;
    }
  }
  pos += hasChecksum ? 4 : 0;
  return pos <= buf.length ? pos - offset : 0;
}

/** Incremental reader: each `readNew()` returns the records appended since the last call. */
export class SessionFileReader {
  constructor(file, { decompress = zstdDecompressor() } = {}) {
    this.file = file;
    this.decompress = decompress;
    this.offset = 0;
    this.pendingLine = "";
    this.decoder = new StringDecoder("utf8");
    this.badFrames = 0;
    this.badLines = 0;
  }

  /** Records appended since the last call; `maxBytes` caps how much is read now. */
  readNew({ maxBytes = Infinity } = {}) {
    let fd;
    try {
      fd = fs.openSync(this.file, "r");
    } catch (error) {
      if (error.code === "ENOENT") {
        return [];
      }
      throw error;
    }
    try {
      const size = fs.fstatSync(fd).size;
      if (size < this.offset) {
        // Replaced or truncated: start over.
        this.offset = 0;
        this.pendingLine = "";
        this.decoder = new StringDecoder("utf8");
      }
      const length = Math.min(size - this.offset, maxBytes);
      if (length <= 0) {
        return [];
      }
      const buf = Buffer.alloc(length);
      const read = fs.readSync(fd, buf, 0, length, this.offset);
      return this.#consume(buf.subarray(0, read));
    } finally {
      fs.closeSync(fd);
    }
  }

  #consume(buf) {
    let pos = 0;
    let text = "";
    while (pos < buf.length) {
      const length = zstdFrameLength(buf, pos);
      if (length === 0) {
        break; // the last frame is still being written
      }
      if (length < 0) {
        // Not a frame boundary: skip to the next magic number.
        const next = buf.indexOf(MAGIC_BYTES, pos + 1);
        this.badFrames += 1;
        if (next === -1) {
          pos = Math.max(pos + 1, buf.length - 3);
          break;
        }
        pos = next;
        continue;
      }
      const frame = buf.subarray(pos, pos + length);
      if (frame.readUInt32LE(0) === ZSTD_MAGIC) {
        try {
          text += this.decoder.write(this.decompress(frame));
        } catch {
          this.badFrames += 1;
        }
      }
      pos += length;
    }
    this.offset += pos;
    const lines = (this.pendingLine + text).split("\n");
    this.pendingLine = lines.pop() ?? "";
    const records = [];
    for (const line of lines) {
      if (!line.trim()) {
        continue;
      }
      try {
        records.push(JSON.parse(line));
      } catch {
        this.badLines += 1;
      }
    }
    return records;
  }
}

// ─── run → session ───────────────────────────────────────────────────────────

/** `$DSH_HOME/sessions` (default `~/.dsh/sessions`). */
export function dshSessionsRoot(env = process.env) {
  return path.join(env.DSH_HOME || path.join(os.homedir(), ".dsh"), "sessions");
}

/** dsh's folder name for a workspace (`C:\a\b-c` → `--C-a-b-c--`); a hint only, the header `cwd` decides. */
export function sessionFolderName(cwd) {
  return `--${String(cwd).replace(/[^A-Za-z0-9]+/g, "-")}--`;
}

function normalizePath(value) {
  const resolved = path.resolve(String(value ?? "")).replace(/\\/g, "/").replace(/\/+$/, "");
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function timeOf(record) {
  return record?.time ?? record?.time0 ?? null;
}

function toMs(iso) {
  const ms = Date.parse(iso ?? "");
  return Number.isFinite(ms) ? ms : null;
}

function normalizeText(text) {
  return String(text ?? "").replace(/\s+/g, " ").trim();
}

function messageText(message) {
  return (message?.content ?? [])
    .filter((part) => part?.type === "text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("\n");
}

/** Session header and first user-written message, read from the start of the file. */
export function readSessionHead(file, { decompress } = {}) {
  const reader = new SessionFileReader(file, { decompress });
  let header = null;
  let firstUserText = null;
  let consumed = 0;
  while (consumed < HEAD_MAX_BYTES) {
    const before = reader.offset;
    const records = reader.readNew({ maxBytes: HEAD_CHUNK_BYTES * (1 + Math.floor(consumed / HEAD_CHUNK_BYTES)) });
    for (const record of records) {
      if (record.type === "session" && !header) {
        header = record;
      } else if (record.type === "user/message" && firstUserText === null && (record.data?.source?.kind ?? "user") === "user") {
        firstUserText = messageText(record.data);
      }
    }
    if (header && firstUserText !== null) {
      break;
    }
    if (reader.offset === before) {
      break; // end of file, or a frame larger than this read
    }
    consumed = reader.offset;
  }
  return header ? { id: header.id, createdAt: header.createdAt, cwd: header.cwd, firstUserText } : null;
}

function listSessionFiles(root, folders) {
  const files = [];
  for (const folder of folders) {
    let entries;
    try {
      entries = fs.readdirSync(path.join(root, folder), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) {
        continue;
      }
      const file = path.join(root, folder, entry.name, "session.jsonl.zstd");
      try {
        files.push({ id: entry.name, file, mtimeMs: fs.statSync(file).mtimeMs });
      } catch {
        // Folder without a log yet.
      }
    }
  }
  return files;
}

function listWorkspaceFolders(root) {
  try {
    return fs.readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  } catch {
    return [];
  }
}

/** Text a run's session must contain in its first user message: the stored prompt or review focus. */
export function promptProbe(job) {
  const raw = job?.request?.prompt ?? job?.request?.focusText ?? "";
  const probe = normalizeText(raw).slice(0, PROMPT_PROBE_CHARS);
  return probe.length >= MIN_PROMPT_PROBE_CHARS ? probe : null;
}

function startWindow(job, now) {
  const created = toMs(job.createdAt);
  if (created === null) {
    return null;
  }
  const finished = toMs(job.finishedAt);
  const end = Math.min(created + SESSION_START_WINDOW_MS, finished !== null ? finished + SESSION_START_SLACK_MS : now);
  return { from: created - SESSION_START_SLACK_MS, to: end };
}

/**
 * Pair headless runs with sessions: first every run whose prompt matches a
 * session in its window, then the rest by time, oldest run first, so two runs
 * started close together each keep their own session.
 */
export function pairRunsWithSessions(jobs, sessions, now = Date.now()) {
  const ordered = [...jobs].sort((a, b) => (toMs(a.createdAt) ?? 0) - (toMs(b.createdAt) ?? 0));
  const byTime = [...sessions].sort((a, b) => a.createdAt - b.createdAt);
  const claimed = new Set();
  const result = new Map();
  for (const pass of ["prompt", "time"]) {
    for (const job of ordered) {
      if (result.has(job.id)) {
        continue;
      }
      const window = startWindow(job, now);
      if (!window) {
        continue;
      }
      const probe = promptProbe(job);
      const candidates = byTime.filter(
        (session) => !claimed.has(session.id) && session.createdAt >= window.from && session.createdAt <= window.to
      );
      const pick =
        pass === "prompt"
          ? probe && candidates.find((session) => normalizeText(session.firstUserText).includes(probe))
          : candidates[0];
      if (pick) {
        claimed.add(pick.id);
        result.set(job.id, { session: pick, link: pass });
      }
    }
  }
  return result;
}

/**
 * Find the dsh session log of `job`. `jobs` are the workspace's other runs
 * (headless runs started close together must not share a session).
 * Returns `{ file, sessionId, link, fromTime, toTime }`; link is `session-id`,
 * `prompt` (start time and prompt) or `time` (start time only).
 */
export function resolveRunSession({ job, jobs = [], workspaceRoot, sessionsRoot = dshSessionsRoot(), now = Date.now(), decompress } = {}) {
  const cwd = workspaceRoot ?? job.workspaceRoot ?? job.request?.cwd;
  const hint = sessionFolderName(cwd);
  const allFolders = listWorkspaceFolders(sessionsRoot);
  const folderOrder = [hint, ...allFolders.filter((name) => name !== hint)];

  if (job.dshSessionId) {
    for (const folder of folderOrder) {
      const file = path.join(sessionsRoot, folder, job.dshSessionId, "session.jsonl.zstd");
      if (fs.existsSync(file)) {
        // A broker session holds every turn sent to it: keep this run's.
        const created = toMs(job.createdAt);
        const finished = toMs(job.finishedAt);
        return {
          file,
          sessionId: job.dshSessionId,
          link: "session-id",
          fromTime: created !== null ? created - 1000 : null,
          toTime: finished !== null ? finished + 1000 : null
        };
      }
    }
    throw new Error(`No dsh session log found for run ${job.id} (dsh session ${job.dshSessionId}) under ${sessionsRoot}.`);
  }

  const headless = jobs.filter((entry) => !entry.dshSessionId && entry.id !== job.id).concat(job);
  const target = startWindow(job, now);
  if (!target) {
    throw new Error(`Run ${job.id} has no start time; cannot find its dsh session.`);
  }
  // Runs whose window overlaps this one compete for the same sessions.
  const competing = headless.filter((entry) => {
    const window = startWindow(entry, now);
    return window && window.from <= target.to && window.to >= target.from;
  });
  const earliest = Math.min(...competing.map((entry) => startWindow(entry, now).from));
  const latest = Math.max(...competing.map((entry) => startWindow(entry, now).to));
  const workspace = normalizePath(cwd);

  const collect = (folders) => {
    const sessions = [];
    for (const candidate of listSessionFiles(sessionsRoot, folders)) {
      if (candidate.id.startsWith("cc-") || candidate.mtimeMs < earliest) {
        continue; // broker session, or last written before any of these runs started
      }
      const head = readSessionHead(candidate.file, { decompress });
      if (!head || normalizePath(head.cwd) !== workspace || head.createdAt < earliest || head.createdAt > latest) {
        continue;
      }
      sessions.push({ ...head, id: head.id ?? candidate.id, file: candidate.file });
    }
    return sessions;
  };

  let sessions = collect([hint]);
  let match = pairRunsWithSessions(competing, sessions, now).get(job.id);
  if (!match) {
    sessions = collect(folderOrder);
    match = pairRunsWithSessions(competing, sessions, now).get(job.id);
  }
  if (!match) {
    const active = !TERMINAL_STATUSES.has(job.status);
    throw new Error(
      active
        ? `No dsh session matches run ${job.id} yet: dsh may still be starting. Try again in a few seconds, or use --follow to wait.`
        : `No dsh session matches run ${job.id}: none was created in ${cwd} within ${SESSION_START_WINDOW_MS / 60_000} minutes of its start (${job.createdAt}) under ${sessionsRoot}.`
    );
  }
  return { file: match.session.file, sessionId: match.session.id, link: match.link, fromTime: null, toTime: null };
}

// ─── session state ───────────────────────────────────────────────────────────

const ARGUMENT_KEYS = ["file_path", "path", "command", "cmd", "script", "query", "url", "glob", "objective", "description", "plan"];

function shorten(text, limit) {
  const single = String(text ?? "").replace(/\s+/g, " ").trim();
  return single.length > limit ? `${single.slice(0, limit - 1)}…` : single;
}

/** The argument that says what a tool call does: its path, pattern or command. */
export function mainArgument(rawArguments, limit = 120) {
  let args = rawArguments;
  if (typeof rawArguments === "string") {
    try {
      args = JSON.parse(rawArguments);
    } catch {
      return shorten(rawArguments, limit);
    }
  }
  if (!args || typeof args !== "object") {
    return "";
  }
  if (typeof args.pattern === "string") {
    const where = typeof args.path === "string" ? ` in ${args.path}` : "";
    const include = typeof args.include === "string" ? ` (${args.include})` : "";
    return shorten(`${args.pattern}${where}${include}`, limit);
  }
  for (const key of ARGUMENT_KEYS) {
    if (typeof args[key] === "string" && args[key]) {
      return shorten(args[key], limit);
    }
  }
  const first = Object.values(args).find((value) => typeof value === "string" && value);
  return first ? shorten(first, limit) : "";
}

/**
 * Folds session records into what `tail` shows. `ingest()` returns the
 * events the records produced, for `--follow`.
 */
export class SessionState {
  constructor({ fromTime = null, toTime = null } = {}) {
    this.fromTime = fromTime;
    this.toTime = toTime;
    this.header = null;
    this.startTime = null;
    this.lastTime = null;
    this.turn = null;
    this.step = null;
    this.stepCount = 0;
    this.turnEnd = null;
    this.toolCalls = [];
    this.callsById = new Map();
    this.blocks = [];
    this.lastAnswer = null;
    this.finalAnswer = null;
  }

  ingest(records) {
    const events = [];
    for (const record of records) {
      if (record.type === "session") {
        this.header = record;
        continue;
      }
      const time = timeOf(record);
      if (time !== null && ((this.fromTime !== null && time < this.fromTime) || (this.toTime !== null && time > this.toTime))) {
        continue;
      }
      if (time !== null) {
        this.startTime ??= time;
        this.lastTime = time;
      }
      const data = record.data ?? {};
      switch (record.type) {
        case "turn/start":
          this.turn = data.turn ?? this.turn;
          this.turnEnd = null;
          this.finalAnswer = null;
          break;
        case "step/start":
          this.step = data.step ?? this.step;
          this.stepCount += 1;
          break;
        case "reasoning-chunks":
        case "text-chunks": {
          const kind = record.type === "reasoning-chunks" ? "thinking" : "text";
          const text = (data.texts ?? []).join("");
          if (!text) {
            break;
          }
          const key = `${data.turn}:${data.step}:${data.index}:${kind}`;
          let block = this.blocks.at(-1);
          const isNew = !block || block.key !== key;
          if (isNew) {
            block = { key, kind, turn: data.turn ?? this.turn, step: data.step ?? this.step, text: "" };
            this.blocks.push(block);
            if (this.blocks.length > MAX_KEPT_BLOCKS) {
              this.blocks.shift();
            }
          }
          block.text += text;
          events.push({ event: "text", kind, step: block.step, newBlock: isNew, text });
          break;
        }
        case "tool/call": {
          const call = {
            id: data.callId ?? null,
            name: data.name ?? "tool",
            argument: mainArgument(data.arguments),
            step: data.step ?? this.step,
            time,
            status: "running",
            error: null
          };
          this.toolCalls.push(call);
          if (call.id) {
            this.callsById.set(call.id, call);
          }
          events.push({ event: "tool", call });
          break;
        }
        case "tool/result": {
          for (const part of data.message?.content ?? []) {
            if (part?.type !== "tool-result") {
              continue;
            }
            const call = this.callsById.get(part.toolCallId ?? data.message?.source?.callId);
            if (!call) {
              continue;
            }
            call.status = part.isError ? "error" : "ok";
            if (part.isError) {
              const text = (part.content ?? []).map((item) => item?.text ?? "").join(" ");
              call.error = shorten(text.split(/\r?\n/)[0] || data.error?.code || "error", 160);
            }
            events.push({ event: "tool-result", call });
          }
          break;
        }
        case "assistant/message": {
          const message = data.message ?? {};
          const text = messageText(message);
          const callsTools = (message.content ?? []).some((part) => part?.type === "tool-call");
          if (text.trim()) {
            this.lastAnswer = { text, step: data.step ?? this.step, final: !callsTools };
          }
          break;
        }
        case "turn/end":
          this.turnEnd = data.reason?.kind ?? "ended";
          this.finalAnswer = this.lastAnswer?.final ? this.lastAnswer.text : null;
          events.push({ event: "turn-end", reason: this.turnEnd, finalAnswer: this.finalAnswer });
          break;
        default:
          break;
      }
    }
    return events;
  }

  /** Latest thinking/text, newest blocks first until `chars` are filled, returned oldest first. */
  textTail(chars, { includeThinking = true, includeText = true } = {}) {
    const picked = [];
    let left = chars;
    for (let i = this.blocks.length - 1; i >= 0 && left > 0; i -= 1) {
      const block = this.blocks[i];
      if ((block.kind === "thinking" && !includeThinking) || (block.kind === "text" && !includeText) || !block.text.trim()) {
        continue;
      }
      const text = block.text.length > left ? `…${block.text.slice(block.text.length - left)}` : block.text;
      left -= block.text.length;
      picked.unshift({ kind: block.kind, step: block.step, text });
    }
    return picked;
  }
}

// ─── redaction ───────────────────────────────────────────────────────────────

const SECRET_PATTERNS = [
  [/(authorization["']?\s*[:=]\s*["']?)(?:(?:bearer|basic|token)\s+)?[^\s"',}]+/gi, "$1[redacted]"],
  [/\bbearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer [redacted]"],
  [/((?:api[_-]?key|access[_-]?token|auth[_-]?token|secret|password|passwd|token)["']?\s*[:=]\s*["']?)[^\s"',}]{6,}/gi, "$1[redacted]"],
  [/\b(sk|pk|rk)-[A-Za-z0-9_-]{16,}/g, "$1-[redacted]"],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}/g, "[redacted]"],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}/g, "[redacted]"],
  [/\bAKIA[0-9A-Z]{16}\b/g, "[redacted]"],
  [/\bAIza[0-9A-Za-z_-]{30,}/g, "[redacted]"]
];

/** Mask anything that looks like an API key, token or Authorization header. */
export function redactSecrets(text) {
  let out = String(text ?? "");
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

/** `redactSecrets` over every string of a JSON-like value. */
export function redactDeep(value) {
  if (typeof value === "string") {
    return redactSecrets(value);
  }
  if (Array.isArray(value)) {
    return value.map(redactDeep);
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redactDeep(item)]));
  }
  return value;
}

// ─── rendering ───────────────────────────────────────────────────────────────

const LINK_LABELS = {
  "session-id": "by session id",
  prompt: "by start time and prompt",
  time: "by start time only: check it is the right one"
};

export function formatElapsed(ms) {
  if (!Number.isFinite(ms) || ms < 0) {
    return "?";
  }
  const total = Math.round(ms / 1000);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  if (hours) {
    return `${hours}h ${String(minutes).padStart(2, "0")}m`;
  }
  return minutes ? `${minutes}m ${String(seconds).padStart(2, "0")}s` : `${seconds}s`;
}

function isFinished(job, state) {
  return TERMINAL_STATUSES.has(job.status) || (job.status !== "running" && job.status !== "queued" && state.turnEnd !== null);
}

/** What the run is doing, as shown: a recorded `queued` whose session already works is `running`. */
function displayStatus(job, state) {
  if (job.status === "queued" && state.stepCount > 0) {
    return "running";
  }
  return job.status ?? "unknown";
}

function textCharsFor(reasoning) {
  return reasoning === "more" ? MORE_TEXT_CHARS : DEFAULT_TEXT_CHARS;
}

/** JSON view of one run's session. */
export function buildTailPayload({ job, session, state, lines = DEFAULT_TAIL_LINES, reasoning = "default", now = Date.now() }) {
  const finished = isFinished(job, state);
  const start = state.startTime ?? state.header?.createdAt ?? null;
  const end = finished ? state.lastTime : now;
  const failed = state.toolCalls.filter((call) => call.status === "error").length;
  const finalAnswer = finished ? (state.finalAnswer ?? state.lastAnswer?.text ?? null) : null;
  const text =
    reasoning === "off"
      ? state.textTail(textCharsFor(reasoning), { includeThinking: false, includeText: !finalAnswer })
      : state.textTail(textCharsFor(reasoning), { includeText: !finalAnswer });
  return redactDeep({
    job: {
      id: job.id,
      kind: job.kindLabel ?? job.kind,
      title: job.title ?? null,
      status: displayStatus(job, state),
      recordedStatus: job.status ?? null,
      createdAt: job.createdAt ?? null,
      finishedAt: job.finishedAt ?? null
    },
    session: { id: session.sessionId, file: session.file, link: session.link },
    finished,
    elapsedMs: start !== null && end !== null ? end - start : null,
    turn: state.turn,
    step: state.step,
    stepCount: state.stepCount,
    turnEnd: state.turnEnd,
    toolCallCount: state.toolCalls.length,
    failedToolCalls: failed,
    toolCalls: state.toolCalls.slice(-Math.max(0, lines)).map(({ id, name, argument, step, status, error }) => ({
      id,
      name,
      argument,
      step,
      status,
      error
    })),
    text,
    finalAnswer
  });
}

const STATUS_MARK = { ok: "✓", error: "✗", running: "…" };

function toolLine(call) {
  const step = call.step !== null && call.step !== undefined ? `step ${call.step}` : "";
  const error = call.status === "error" && call.error ? `  — ${call.error}` : "";
  return `  ${step.padEnd(8)} ${STATUS_MARK[call.status] ?? "?"} ${call.name.padEnd(6)} ${call.argument}${error}`.trimEnd();
}

function blockHeading(block) {
  return `[${block.kind === "thinking" ? "thinking" : "text"}${block.step !== null && block.step !== undefined ? ` · step ${block.step}` : ""}]`;
}

/** Plain-text view of `buildTailPayload`'s result. */
export function renderTailPayload(payload) {
  const { job } = payload;
  const head = [
    `${job.title ?? job.kind} — ${job.id} · ${job.status}`,
    `elapsed ${formatElapsed(payload.elapsedMs)}`,
    payload.turn !== null ? `turn ${payload.turn}` : null,
    `${payload.stepCount} steps`,
    `${payload.toolCallCount} tool calls${payload.failedToolCalls ? ` (${payload.failedToolCalls} failed)` : ""}`
  ].filter(Boolean);
  const lines = [head.join(" · "), `dsh session: ${payload.session.id} (matched ${LINK_LABELS[payload.session.link] ?? payload.session.link})`, `log: ${payload.session.file}`];
  if (payload.toolCalls.length) {
    lines.push("", `Last ${payload.toolCalls.length} tool calls:`, ...payload.toolCalls.map(toolLine));
  } else {
    lines.push("", "No tool calls yet.");
  }
  if (payload.text.length) {
    lines.push("", payload.finished ? "Last thinking:" : "Now:");
    for (const block of payload.text) {
      lines.push(blockHeading(block), block.text.trim());
    }
  }
  if (payload.finished) {
    lines.push("", `Run finished (${job.status}${payload.turnEnd ? `, turn ${payload.turnEnd}` : ""}).`);
    if (payload.finalAnswer) {
      lines.push("", "Final answer:", payload.finalAnswer.trim());
    }
  }
  return `${redactSecrets(lines.join("\n"))}\n`;
}

// ─── entry points ────────────────────────────────────────────────────────────

/** One-shot `tail`: `{ payload, rendered }` for a run. */
export function tailRun({ job, jobs = [], workspaceRoot, sessionsRoot, lines, reasoning, now = Date.now(), zlibImpl } = {}) {
  const decompress = zstdDecompressor(zlibImpl);
  const session = resolveRunSession({ job, jobs, workspaceRoot, sessionsRoot, now, decompress });
  const state = new SessionState({ fromTime: session.fromTime, toTime: session.toTime });
  state.ingest(new SessionFileReader(session.file, { decompress }).readNew());
  const payload = buildTailPayload({ job, session, state, lines, reasoning, now });
  return { payload, rendered: renderTailPayload(payload) };
}

function sleepFor(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal?.addEventListener("abort", done, { once: true });
  });
}

/**
 * `tail --follow`: print the summary, then every `intervalMs` only what is
 * new (tool calls, failures, text), until the run's record is terminal or
 * gone, or `signal` aborts. Reads only; never touches the run.
 *
 * getJob() returns the run's current (reconciled) record or null.
 */
export async function followRun({
  job,
  jobs = [],
  workspaceRoot,
  sessionsRoot,
  lines,
  reasoning = "default",
  json = false,
  getJob = () => job,
  write = (text) => process.stdout.write(text),
  intervalMs = 2000,
  sleep = sleepFor,
  signal = null,
  now = () => Date.now(),
  zlibImpl
} = {}) {
  const decompress = zstdDecompressor(zlibImpl);
  const emit = (value) => write(json ? `${JSON.stringify(redactDeep(value))}\n` : redactSecrets(value));
  let current = job;
  let session = null;
  let waitingShown = false;
  while (!session) {
    try {
      session = resolveRunSession({ job: current, jobs, workspaceRoot, sessionsRoot, now: now(), decompress });
    } catch (error) {
      if (TERMINAL_STATUSES.has(current.status)) {
        throw error;
      }
      if (!waitingShown) {
        emit(json ? { event: "waiting", job: current.id } : `Waiting for the dsh session of ${current.id} to start…\n`);
        waitingShown = true;
      }
      await sleep(intervalMs, signal);
      if (signal?.aborted) {
        return { ended: false, reason: "interrupted" };
      }
      current = getJob() ?? { ...current, status: "cancelled" };
    }
  }

  const reader = new SessionFileReader(session.file, { decompress });
  const state = new SessionState({ fromTime: session.fromTime, toTime: session.toTime });
  state.ingest(reader.readNew());
  const summary = buildTailPayload({ job: current, session, state, lines, reasoning, now: now() });
  if (summary.finished) {
    emit(json ? { event: "summary", ...summary } : renderTailPayload(summary));
    return { ended: true, reason: current.status };
  }
  emit(json ? { event: "summary", ...summary } : `${renderTailPayload(summary)}\n— following (every ${Math.round(intervalMs / 1000)} s, Ctrl-C to stop) —\n`);

  let atLineStart = true;
  const line = (text) => {
    emit(`${atLineStart ? "" : "\n"}${text}\n`);
    atLineStart = true;
  };
  const showText = (event) => (event.kind === "thinking" ? reasoning !== "off" : true);

  for (;;) {
    await sleep(intervalMs, signal);
    if (signal?.aborted) {
      if (!json && !atLineStart) {
        emit("\n");
      }
      return { ended: false, reason: "interrupted" };
    }
    // Read the record before the log: a run that ends between the two reads still gets its last records printed.
    current = getJob() ?? { ...current, status: "gone" };
    const events = state.ingest(reader.readNew());
    // A call that started in this batch prints with its result already in.
    const startedNow = new Set(events.filter((event) => event.event === "tool").map((event) => event.call));
    for (const event of events) {
      if (json) {
        if (event.event === "text" && !showText(event)) {
          continue;
        }
        const { call, ...rest } = event;
        emit(call ? { ...rest, call: { name: call.name, argument: call.argument, step: call.step, status: call.status, error: call.error } } : rest);
        continue;
      }
      if (event.event === "tool") {
        line(toolLine(event.call));
      } else if (event.event === "tool-result" && event.call.status === "error" && !startedNow.has(event.call)) {
        line(`           ✗ ${event.call.name} failed — ${event.call.error ?? "error"}`);
      } else if (event.event === "text" && showText(event)) {
        if (event.newBlock) {
          line(blockHeading(event));
        }
        emit(event.text);
        atLineStart = event.text.endsWith("\n");
      }
    }
    const ended = TERMINAL_STATUSES.has(current.status) || current.status === "gone";
    if (ended) {
      const final = buildTailPayload({ job: current.status === "gone" ? { ...current, status: "completed" } : current, session, state, lines: 0, reasoning, now: now() });
      if (json) {
        emit({ event: "end", status: current.status, elapsedMs: final.elapsedMs, finalAnswer: final.finalAnswer });
      } else {
        line(`— run ${current.status === "gone" ? "record removed" : current.status} after ${formatElapsed(final.elapsedMs)}, ${final.toolCallCount} tool calls —`);
        if (final.finalAnswer) {
          line(`Final answer:\n${final.finalAnswer.trim()}`);
        }
      }
      return { ended: true, reason: current.status };
    }
  }
}
