#!/usr/bin/env node
// Loopback-only HTTP server for the board and session review pages.
//
//   node server.mjs                 bind 127.0.0.1:8787 (override: TODO_BOARD_PORT)
//   ssh -L 8787:localhost:8787 box  then open http://localhost:8787 on your laptop
//
// Security model: binds loopback ONLY. Reachability is the SSH tunnel; the
// server itself is never exposed on the box's public interface.
import { createServer } from "node:http";
import { once } from "node:events";
import { readFileSync, existsSync, readdirSync, mkdirSync, statSync, realpathSync, openSync, readSync, closeSync } from "node:fs";
import { join, sep, dirname, isAbsolute, extname } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { readAllEvents, fold, appendEvent, genId, isTaskId, nowTs, STATUSES, root, artifactsDir } from "./lib.mjs";
import { attach } from "./attach.mjs";
import { parseSession, compactPrompt } from "./session-parse.mjs";
import { commentBlock, freshPrompt } from "./prompts.mjs";
import { describeSession } from "./session-info.mjs";
import * as inbox from "./inbox.mjs";

const PORT = Number(process.env.TODO_BOARD_PORT || 8787);
const HOST = "127.0.0.1";
const ASSETS = join(dirname(fileURLToPath(import.meta.url)), "public");
const OMP = process.env.OMP_BIN || "omp"; // resolved on PATH
const MAX_SPAWN = Number(process.env.TODO_BOARD_MAX_SPAWN) || 3;
// idle cap: a running session is killed if it produces no activity (assistant
// output / tool traffic) for this long. A review send spawns a fresh run, so
// "your comment / response" resets the clock the same way. Override in minutes.
const IDLE_MS = (Number(process.env.TODO_BOARD_IDLE_MIN) || 30) * 60_000;
// auto-archive: a session card with no activity (board open, transcript write,
// or any task event) for this many days is marked done + archived. 0 disables.
const ARCHIVE_DAYS = Number(process.env.TODO_BOARD_ARCHIVE_DAYS ?? 3);
const ARCHIVE_SWEEP_MS = 15 * 60_000;
const OPENED_THROTTLE_MS = 10 * 60_000;
const running = new Map(); // only board-owned children may be interrupted
const queue = new Map(); // taskId -> pending reviews in submission order

// Bound the LRU by source bytes. A large transcript can still be read without
// retaining it (and its parsed turns) for the lifetime of the server.
const CACHE_BYTES = 64 * 1024 * 1024;
const cache = new Map();
let cachedBytes = 0;
const version = (st) => `${st.dev}-${st.ino}-${st.ctimeMs}-${st.mtimeMs}-${st.size}`;
function sessionCached(path, st = statSync(path)) {
  const key = version(st);
  const hit = cache.get(path);
  if (hit) {
    cache.delete(path);
    if (hit.key === key) {
      cache.set(path, hit);
      return hit;
    }
    cachedBytes -= hit.size;
  }
  const parsed = parseSession(readFileSync(path, "utf8"));
  const ent = { key, parsed, size: st.size };
  if (st.size && st.size <= CACHE_BYTES) {
    while (cachedBytes + st.size > CACHE_BYTES || cache.size >= 64) {
      const oldest = cache.keys().next().value;
      cachedBytes -= cache.get(oldest).size;
      cache.delete(oldest);
    }
    cache.set(path, ent);
    cachedBytes += st.size;
  }
  return ent;
}
const parseSessionCached = (path) => sessionCached(path).parsed;

// ---- state read: fold live history; rev = event count (cheap change signal) ----
function snapshot() {
  const events = readAllEvents();
  const board = fold(events);
  const live = {};
  for (const t of board.tasks) {
    describeSession(t);
    const link = terminalLink(t.id);
    if (link) live[t.id] = { pid: link.pid };
  }
  return { rev: events.length, board, spawning: [...running.keys()], cap: MAX_SPAWN, live };
}

// ---- terminal link: deliver board input into the live terminal session ----
// An interactive omp session bound to a card heartbeats <root>/live/<task>.json
// (the omp hook, every 3s). While it is fresh and its pid exists, a review is
// dropped in <root>/inbox/<task>/ and the hook submits it as a user message in
// that terminal: one transcript, one thread. Spawning `omp -p --resume` there
// would fork the transcript instead, because the terminal holds it open.
const LIVE_FRESH_MS = 15_000;
function terminalLink(taskId) {
  try {
    const L = JSON.parse(readFileSync(join(root(), "live", taskId + ".json"), "utf8"));
    if (!Number.isInteger(L?.pid) || L.pid <= 0 || !Number.isFinite(L.ts) || Math.abs(Date.now() - L.ts) > LIVE_FRESH_MS) return null;
    process.kill(L.pid, 0);
    return L;
  } catch { return null; }
}
function queueState(t) {
  const link = terminalLink(t.id);
  const pending = inbox.pending(t.id).map(item => ({
    id: item.id, origin: item.origin || "board", mode: item.mode || "queue",
    text: (item.preview || item.text).slice(0, 500),
    waiting: !link || (item.file && item.file !== link.file),
  }));
  for (const item of queue.get(t.id) || []) {
    pending.push({ id: item.id, origin: "board", mode: item.mode, text: item.preview.slice(0, 500) });
  }
  return { pending, terminal: !!link, sharedQueue: !!link?.queue, busy: running.has(t.id) || !!link?.busy };
}

function cancelPrompt(taskId, id) {
  const items = queue.get(taskId);
  const index = items?.findIndex(item => item.id === id) ?? -1;
  if (index < 0) return inbox.cancel(taskId, id);
  items.splice(index, 1);
  if (!items.length) queue.delete(taskId);
  return true;
}

// Recheck the target at submission, not just when the page last polled.
function confirmBackground(t, payload) {
  if (!t?.session || t.origin_session === "remote") return;
  const worker = running.get(t.id);
  const interrupt = worker && payload.mode === "now";
  const key = JSON.stringify([t.session, !!payload.compact, interrupt ? worker.child.pid : null]);
  if (payload.confirmation === key) return;
  const action = interrupt ? "Stop the current background run? Work already performed cannot be undone. " : "";
  const warning = payload.compact ? "Compact resume starts a separate conversation with reduced context."
    : "A background resume may fork this conversation. The board will follow the new copy, not your original terminal.";
  return { ok: false, code: 409, confirmation: key, error: action + warning + " Continue?" };
}

// ---- human edits -> events on the 'human' segment (single writer = this proc) ----
const ALLOWED_OPS = new Set(["add", "update", "note", "drop"]);
const FIELD_KEYS = new Set(["title", "status", "priority", "owner", "notes", "order", "text", "archived", "rank"]);

function sanitize(e) {
  if (!e || !ALLOWED_OPS.has(e.op)) return null;
  const out = { op: e.op };
  out.id = e.id ?? (e.op === "add" ? genId() : undefined);
  if (!isTaskId(out.id)) return null;
  for (const k of FIELD_KEYS) {
    if (e[k] === undefined) continue;
    if (k === "rank" && e[k] === null) { out.rank = null; continue; }
    if (["rank", "priority", "order"].includes(k) ? !Number.isFinite(e[k]) : typeof e[k] !== "string") return null;
    out[k] = e[k];
  }
  if (out.status !== undefined && !STATUSES.includes(out.status)) return null;
  if (out.op === "note" && out.text === undefined) return null;
  return out;
}

// ---- helpers ----
const send = (res, code, type, body) => {
  res.writeHead(code, { "content-type": type, "cache-control": "no-store", "x-content-type-options": "nosniff", "x-frame-options": "SAMEORIGIN" });
  res.end(body);
};
const json = (res, code, obj) => send(res, code, "application/json", JSON.stringify(obj));

// ---- anti-rebinding / anti-CSRF: enforce the loopback-only model at L7 ----
// A DNS-rebind or a cross-site fetch from the owner's browser (while the SSH
// tunnel is open) could otherwise reach mutating routes. Legit local/tunnel
// traffic always presents Host: localhost|127.0.0.1 and a same-origin (or
// absent) Origin. Reject anything else before it touches state.
const LOOPBACK_HOST = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;
function originOk(req) {
  const o = req.headers.origin || req.headers.referer;
  if (!o) return true; // curl, same-origin navigations, and tests send none
  try { return new URL(o).origin === new URL(`http://${req.headers.host}`).origin; } catch { return false; }
}

async function readPayload(req, res) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size <= 1 << 20) chunks.push(chunk);
  }
  if (size > 1 << 20) return json(res, 413, { ok: false, error: "body too large" });
  let payload;
  try { payload = JSON.parse(Buffer.concat(chunks, size).toString("utf8")); } catch {}
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return json(res, 400, { ok: false, error: "expected a JSON object" });
  return payload;
}

// ---- per-task artifacts ----
function findTask(id, events = readAllEvents()) {
  return fold(events).tasks.find((t) => t.id === id) || null;
}

const ART_CT = { html: "text/html; charset=utf-8", json: "application/json; charset=utf-8", png: "image/png", webp: "image/webp", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", svg: "image/svg+xml" };
const IMG_FMT = new Set(["png", "webp", "jpg", "jpeg", "gif", "svg"]);
function serveArtifact(req, res, taskId, art) {
  const t = findTask(taskId);
  const a = t && (t.artifacts || []).find((x) => x.art === art);
  if (!a) return json(res, 404, { ok: false, error: "no such artifact" });
  let p;
  try {
    const base = join(realpathSync(artifactsDir()), taskId);
    p = realpathSync(join(artifactsDir(), a.file));
    if (!p.startsWith(base + sep)) return json(res, 403, { ok: false, error: "outside task artifacts" });
  } catch { return json(res, 404, { ok: false, error: "missing body" }); }
  const ct = Object.hasOwn(ART_CT, a.format) ? ART_CT[a.format] : "text/plain; charset=utf-8";
  if (IMG_FMT.has(a.format)) {
    // figures are large but stable once written — revalidate cheaply via ETag
    let st; try { st = statSync(p); } catch { return json(res, 404, { ok: false, error: "missing body" }); }
    const etag = '"' + Math.round(st.mtimeMs) + "-" + st.size + '"';
    if (req && req.headers["if-none-match"] === etag) { res.writeHead(304, { etag, "cache-control": "no-cache" }); return res.end(); }
    const h = { "content-type": ct, "cache-control": "no-cache", "x-content-type-options": "nosniff", etag };
    if (a.format === "svg") h["content-security-policy"] = "sandbox; default-src 'none'; style-src 'unsafe-inline'";
    res.writeHead(200, h);
    return res.end(readFileSync(p));
  }
  // html bodies render in a scripts-OFF sandboxed iframe; CSP is defence-in-depth
  // for anyone hitting the raw URL directly (no scripts, no exfil, no framing games).
  const headers = { "content-type": ct, "cache-control": "no-store", "x-content-type-options": "nosniff" };
  if (a.format === "html") headers["content-security-policy"] = "sandbox; default-src 'none'; img-src data:; style-src 'unsafe-inline'; font-src data:; form-action 'none'; base-uri 'none'";
  res.writeHead(200, headers);
  res.end(readFileSync(p));
}

// omp writes sessions here; the board's spawned workers write per-task sessions
// under root()/sessions/<taskId>. Both are trusted roots for import + resume.
const SESSIONS_ROOT = join(homedir(), ".omp", "agent", "sessions");
function underSessions(p) {
  let rp;
  try {
    rp = realpathSync(p);
    if (!rp.endsWith(".jsonl") || !statSync(rp).isFile()) return false;
  } catch { return false; }
  for (const dir of [SESSIONS_ROOT, join(root(), "sessions")]) {
    try { if (rp.startsWith(realpathSync(dir) + sep)) return true; } catch {}
  }
  return false;
}
// newest .jsonl DIRECTLY under `dir` (a per-task session dir). Deterministic
// capture: adoption + live-tail read only the task's OWN dir, never the whole
// sessions root, so two concurrent sessions can never cross-bind transcripts.
function newestInDir(dir, since = 0) {
  let best = null, bestM = since;
  let ents; try { ents = readdirSync(dir, { withFileTypes: true }); } catch { return null; }
  for (const e of ents) {
    if (!e.isFile() || !e.name.endsWith(".jsonl")) continue;
    try { const mt = statSync(join(dir, e.name)).mtimeMs; if (mt >= bestM) { bestM = mt; best = join(dir, e.name); } } catch {}
  }
  return best;
}
// `omp -p --resume <file>` does NOT append to <file>: it forks a NEW transcript
// next to the original (its `session` record carries parentSession = the
// resumed id) and ignores --session-dir. Without following that fork the
// reply only exists as the captured-stdout artifact and never reaches the chat.
function sessionHead(file) {
  let fd;
  try {
    fd = openSync(file, "r");
    const buf = Buffer.alloc(16384);
    const n = readSync(fd, buf, 0, buf.length, 0);
    for (const line of buf.toString("utf8", 0, n).split("\n")) {
      try { const r = JSON.parse(line); if (r.type === "session") return r; } catch {}
    }
  } catch {} finally { if (fd !== undefined) try { closeSync(fd); } catch {} }
  return null;
}
// newest fork of `parentFile` created at/after sinceMs. omp names transcripts
// `<ISO creation time with - for :/.>_<id>.jsonl`, so the name prefix filters
// candidates without a stat; only those get their header read.
function findFork(parentFile, sinceMs) {
  const parent = sessionHead(parentFile);
  if (!parent || !parent.id) return null;
  const floor = new Date(sinceMs).toISOString().replace(/[:.]/g, "-");
  const dir = dirname(parentFile);
  let names; try { names = readdirSync(dir); } catch { return null; }
  let best = null;
  for (const n of names) {
    if (!n.endsWith(".jsonl") || n.slice(0, floor.length) < floor) continue;
    const p = join(dir, n);
    if (p === parentFile) continue;
    const h = sessionHead(p);
    if (h && h.parentSession === parent.id && (!best || n > best.n)) best = { n, p };
  }
  return best && best.p;
}

// ---- unified session runner (confirm-gated in UI, capped here) ----
// mode: "task" (own session, --continue), "resume" (resume a .jsonl by path),
//       "compact" (fresh session seeded with omp's own rollup + comments).
async function runSession(t, { mode = "task", promptOverride = null, resumePath = null, label = "" } = {}) {
  if (!t) return { ok: false, code: 404, error: "no such task" };
  const taskId = t.id;
  if (running.has(taskId)) return { ok: false, code: 409, error: "a session is already running for this task" };
  if (running.size >= MAX_SPAWN) return { ok: false, code: 429, error: `cap reached: ${running.size}/${MAX_SPAWN} sessions running` };

  const env = { ...process.env, TODO_BOARD_DIR: root(), TODO_BOARD_TASK: taskId };
  // Every task keeps its transcript in ONE stable dir. Capture is deterministic:
  // the review view adopts from HERE (never "newest .jsonl anywhere"), so two
  // concurrent sessions can never cross-bind, and the file is live-tailable.
  const sessDir = join(root(), "sessions", taskId);
  mkdirSync(sessDir, { recursive: true });

  let args, verb;
  if (mode === "compact") {
    args = ["-p", "--print-thoughts", "--session-dir", sessDir, promptOverride || "Continue."]; // fresh, seeded prompt
    verb = "started (compact)";
  } else if (mode === "resume") {
    if (!resumePath || !underSessions(resumePath)) return { ok: false, code: 400, error: "resume path missing or outside sessions root" };
    args = (dirname(resumePath) === sessDir && newestInDir(sessDir) === resumePath)
      ? ["-p", "--print-thoughts", "--session-dir", sessDir, "--continue", promptOverride || "Continue."]        // own session: continue in place
      : ["-p", "--print-thoughts", "--session-dir", sessDir, "--resume", resumePath, promptOverride || "Continue."]; // external: resume, store here
    verb = "resumed";
  } else {
    const resuming = !!newestInDir(sessDir);
    args = ["-p", "--print-thoughts", "--session-dir", sessDir];
    if (resuming) args.push("--continue");
    args.push(promptOverride || freshPrompt(t, resuming));
    verb = resuming ? "resumed" : "started";
  }

  const startMs = Date.now();
  let child;
  try {
    // detached: own process group/session so a server restart (KillMode=process)
    // never reaches in-flight workers; parent still signals by pid for idle-kill.
    child = spawn(OMP, args, { cwd: root(), env, stdio: ["ignore", "pipe", "pipe"], detached: true });
    // ENOENT and EACCES arrive as 'error', not 'exit'. Reserve the slot
    // before awaiting launch, and only mark the task doing after success.
    running.set(taskId, { child });
    await once(child, "spawn");
  } catch (e) {
    running.delete(taskId);
    return { ok: false, code: 500, error: "spawn failed: " + (e && e.message) };
  }
  // Register cleanup before writing any events: a log write can fail even
  // after the OS has successfully launched the process.

  // live-bind: point the task at the worker's .jsonl as soon as it appears in
  // the per-task dir, so the review page tails new turns in real time — not only
  // once the run exits. Only emits an event when the bound file actually changes.
  let bound = resumePath;
  const bind = (f) => { if (f && f !== bound) { bound = f; try { appendEvent("spawner", { op: "update", id: taskId, session: f }); } catch {} } };
  const locate = () => newestInDir(sessDir, startMs) || (resumePath ? findFork(resumePath, startMs) : null);
  const binder = setInterval(() => { try { bind(locate()); } catch {} }, 1500);
  binder.unref();

  let out = "", lastActivity = Date.now(), interrupted = "", lastFileM = 0;
  const cap = (d) => { lastActivity = Date.now(); out += d; if (out.length > 4_000_000) out = out.slice(-4_000_000); };
  child.stdout.setEncoding("utf8").on("data", cap);
  child.stderr.setEncoding("utf8").on("data", cap);
  child.on("error", (e) => cap(`\n[spawn error] ${e && e.message}\n`));
  // if the parent exits mid-run, the orphaned child's pipe breaks; swallow the
  // resulting stream error so it never throws in (a since-restarted) parent.
  child.stdout.on("error", () => {});
  child.stderr.on("error", () => {});
  // kill on idle: no activity for IDLE_MS. Activity = stdout OR transcript growth,
  // so an agent mid-tool-call (quiet on stdout but still writing turns) is never
  // mistaken for idle and killed.
  const worker = running.get(taskId);
  worker.interrupt = reason => {
    if (interrupted || !child.kill("SIGTERM")) return false;
    interrupted = reason;
    clearInterval(idle);
    worker.killTimer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }, 5000);
    worker.killTimer.unref();
    return true;
  };
  const idle = setInterval(() => {
    try { if (bound) { const mt = statSync(bound).mtimeMs; if (mt > lastFileM) { lastFileM = mt; lastActivity = Date.now(); } } } catch {}
    if (Date.now() - lastActivity >= IDLE_MS) {
      worker.interrupt(`${Math.round(IDLE_MS / 60000)}m idle cap hit (no assistant activity)`);
    }
  }, Math.max(1000, Math.min(30_000, IDLE_MS)));
  idle.unref();
  child.once("close", (exitCode) => {
    clearInterval(idle); clearInterval(binder); clearTimeout(worker.killTimer);
    running.delete(taskId);
    try {
      attach("spawner", taskId, "output", `${label || "session"} response${interrupted ? " (interrupted)" : ` (exit ${exitCode})`}`, { body: out || "(no output captured)", format: "text" });
      // Only adopt a transcript written by this run; otherwise keep the
      // existing binding (including a session resumed in place).
      const adopt = locate();
      const cur = findTask(taskId);
      if (adopt && cur && adopt !== cur.session) appendEvent("spawner", { op: "update", id: taskId, session: adopt });
      if (interrupted) {
        // don't close it out and keep it in Current Sessions — just flag it as
        // stopped-but-resumable (status is left untouched).
        appendEvent("spawner", { op: "update", id: taskId, interrupted: true });
        appendEvent("spawner", { op: "log", id: taskId, text: `Interrupted — ${interrupted}; stopped but still open to resume` });
      } else {
        appendEvent("spawner", { op: "log", id: taskId, text: `session finished (exit ${exitCode})` });
      }
    } catch (e) { console.error("recording session result:", e); }
    drainReviews(taskId).catch(e => console.error("draining reviews:", e));
  });
  appendEvent("spawner", { op: "update", id: taskId, status: "doing", interrupted: false, archived: "" });
  appendEvent("spawner", { op: "log", id: taskId, text: `▶ ${verb} omp session${label ? " — " + label : ""} (pid ${child.pid})` });
  return { ok: true, code: 200, pid: child.pid, running: running.size };
}
function spawnSession(taskId, payload) {
  const t = findTask(taskId);
  const L = terminalLink(taskId);
  if (L) return { ok: false, code: 409, error: `this session is open in a terminal (pid ${L.pid}); continue it there, or send a review from its page` };
  const warning = confirmBackground(t, payload);
  if (warning) return warning;
  return t?.session ? runSession(t, { mode: "resume", resumePath: t.session, label: "resume" }) : runSession(t);
}

async function runReview(t, review, link) {
  if (!t?.session || (!link && !existsSync(t.session))) return { ok: false, code: 400, error: "task has no associated session" };
  const id = t.id;
  const { block, compact, label } = review;
  if (link) {
    if (link.file && link.file !== t.session && t.origin_session !== "remote") {
      return { ok: false, code: 409, error: "The linked terminal changed sessions. Refresh before sending." };
    }
    if (!link.queue && review.mode === "now") {
      return { ok: false, code: 409, error: "This terminal does not support Send now. Restart omp to load the updated hook." };
    }
    inbox.enqueue(id, { text: block, label, preview: review.preview, mode: review.mode, origin: "board", file: link.file }, !link.queue);
    return { ok: true, code: 202, queued: true, target: "terminal" };
  }
  return compact
    ? runSession(t, { mode: "compact", promptOverride: compactPrompt(parseSessionCached(t.session), block), label: label + " (compact)" })
    : runSession(t, { mode: "resume", resumePath: t.session, promptOverride: block, label });
}

async function drainReviews(id) {
  while (!running.has(id) && queue.has(id)) {
    const pending = queue.get(id);
    const review = pending.shift();
    if (!pending.length) queue.delete(id);
    try {
      const result = await runReview(findTask(id), review, terminalLink(id));
      if (result.ok) continue;
      throw new Error(result.error);
    } catch (e) {
      appendEvent("reviewer", { op: "log", id, text: `Queued review failed: ${e.message}\n${review.block}` });
    }
  }
}

// ---- routes ----
const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${HOST}`);
    let m;
    if (!LOOPBACK_HOST.test(req.headers.host)) return json(res, 403, { ok: false, error: "forbidden host (loopback only)" });
    if (req.method !== "GET" && !originOk(req)) return json(res, 403, { ok: false, error: "cross-origin blocked" });
    const payload = req.method === "POST" ? await readPayload(req, res) : null;
    if (res.writableEnded) return;
    if (req.method === "GET" && url.pathname === "/") return send(res, 200, "text/html; charset=utf-8", PAGE);
    if (req.method === "GET" && url.pathname === "/api/board") return json(res, 200, snapshot());
    if (req.method === "POST" && url.pathname === "/api/edit") {
      const edits = Array.isArray(payload.edits) ? payload.edits.map(sanitize) : [];
      if (!edits.length || edits.includes(null)) return json(res, 400, { ok: false, error: "invalid edits" });
      for (const edit of edits) appendEvent("human", edit);
      return json(res, 200, { ok: true, applied: edits.length, ...snapshot() });
    }
    if (req.method === "POST" && url.pathname === "/api/spawn") {
      if (!isTaskId(payload.taskId)) return json(res, 400, { ok: false, error: "invalid task id" });
      const r = await spawnSession(payload.taskId, payload);
      return json(res, r.code, { ...r, ...snapshot() });
    }
    // associate an omp session .jsonl with a task (validated under sessions root)
    if (req.method === "POST" && url.pathname === "/api/import-session") {
      const taskId = String(payload.taskId || ""); const path = String(payload.path || "");
      if (!findTask(taskId)) return json(res, 404, { ok: false, error: "no such task" });
      if (!underSessions(path)) return json(res, 400, { ok: false, error: "expected a .jsonl file under a sessions directory" });
      if (running.has(taskId) || terminalLink(taskId) || inbox.pending(taskId).length) return json(res, 409, { ok: false, error: "task has an active session or pending prompts" });
      appendEvent("importer", { op: "update", id: taskId, session: realpathSync(path) });
      return json(res, 200, { ok: true, ...snapshot() });
    }
    // parsed transcript + cost/compaction signals for the review UI
    if (req.method === "GET" && (m = url.pathname.match(/^\/api\/session\/(t_[a-z0-9]+)$/))) {
      const t = findTask(m[1]);
      if (!t) return json(res, 404, { ok: false, error: "no such task" });
      if (!t.session || !existsSync(t.session)) return json(res, 200, { ok: true, hasSession: false, taskId: t.id });
      // conditional cache: a large transcript is only re-sent when the .jsonl
      // (or run state) actually changes — an unchanged reload gets a tiny 304.
      let st; try { st = statSync(t.session); } catch (e) { return json(res, 500, { ok: false, error: "stat failed: " + e.message }); }
      const link = terminalLink(t.id);
      const etag = `"${version(st)}-${running.has(t.id) ? 1 : 0}-${link?.pid || 0}"`;
      if (req.headers["if-none-match"] === etag) { res.writeHead(304, { etag, "cache-control": "no-cache" }); return res.end(); }
      let p; try { p = sessionCached(t.session, st).parsed; } catch (e) { return json(res, 500, { ok: false, error: "parse failed: " + e.message }); }
      const body = JSON.stringify({ ok: true, hasSession: true, taskId: t.id, path: t.session, title: p.title, tokens: p.tokens, promptTokens: p.promptTokens, cost: p.cost, hasCompaction: !!p.compaction, turns: p.turns, running: running.has(t.id), terminal: link ? { pid: link.pid } : null });
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-cache", etag });
      return res.end(body);
    }
    if (req.method === "POST" && url.pathname === "/api/cancel-prompt") {
      const { taskId, id } = payload;
      if (!isTaskId(taskId) || typeof id !== "string") return json(res, 400, { ok: false, error: "invalid prompt" });
      if (!cancelPrompt(taskId, id)) return json(res, 409, { ok: false, error: "Already claimed or cancelled. Check the transcript." });
      return json(res, 200, { ok: true });
    }
    // review: assembled comments -> prompt -> resume the reviewed session
    if (req.method === "POST" && url.pathname === "/api/review") {
      const t = findTask(String(payload.taskId || ""));
      if (!t) return json(res, 404, { ok: false, error: "no such task" });
      // omp creates the file lazily, after the first assistant turn. The
      // matching live hook can already take prompts, but --resume cannot.
      const link = terminalLink(t.id);
      if (!t.session || (!link && !existsSync(t.session))) return json(res, 400, { ok: false, error: "no associated session" });
      if (payload.session && payload.session !== t.session) return json(res, 409, { ok: false, error: "Session changed. Check the transcript before resending." });
      const prompt = typeof payload.prompt === "string" ? payload.prompt.trim() : "";
      const comments = payload.comments ?? [];
      if (!Array.isArray(comments) || (!comments.length && !prompt) || comments.some(c => typeof c?.text !== "string" || !c.text.trim())) {
        return json(res, 400, { ok: false, error: "expected a prompt or non-empty comments" });
      }
      const mode = payload.mode ?? "queue";
      if (mode !== "queue" && mode !== "now") return json(res, 400, { ok: false, error: "invalid delivery mode" });
      if (running.has(t.id) || !link) {
        const warning = confirmBackground(t, payload);
        if (warning) return json(res, warning.code, warning);
      }
      const review = {
        id: inbox.promptId(), mode, compact: !!payload.compact,
        block: [prompt, comments.length ? commentBlock(comments) : ""].filter(Boolean).join("\n\n"),
        preview: [prompt, ...comments.map(c => c.text.trim())].filter(Boolean).join(" · "),
        label: comments.length ? `review (${comments.length} comment${comments.length === 1 ? "" : "s"})` : "prompt",
      };
      const worker = running.get(t.id);
      if (worker) {
        const pending = queue.get(t.id) || [];
        if (mode === "now") {
          if (!worker.interrupt?.("Send now requested")) return json(res, 409, { ok: false, error: "Worker is starting or stopping. Try again shortly." });
          pending.unshift(review);
        } else pending.push(review);
        queue.set(t.id, pending);
        return json(res, 202, { ok: true, queued: true, target: "worker" });
      }
      const r = await runReview(t, review, link);
      return json(res, r.code, r);
    }
    // static client assets (css/js split out of the page templates) + vendored libs
    if (req.method === "GET" && (m = url.pathname.match(/^\/assets\/((?:vendor\/(?:fonts\/)?)?[A-Za-z0-9_-]+(?:\.min)?\.(?:css|js|woff2))$/))) {
      const fp = join(ASSETS, m[1]);
      if (!existsSync(fp)) return json(res, 404, { ok: false, error: "no such asset" });
      let st; try { st = statSync(fp); } catch (e) { return json(res, 500, { ok: false, error: "stat failed: " + e.message }); }
      const etag = '"' + Math.round(st.mtimeMs) + "-" + st.size + '"';
      if (req.headers["if-none-match"] === etag) { res.writeHead(304, { etag, "cache-control": "no-cache" }); return res.end(); }
      const ct = m[1].endsWith(".css") ? "text/css; charset=utf-8" : m[1].endsWith(".woff2") ? "font/woff2" : "text/javascript; charset=utf-8";
      res.writeHead(200, { "content-type": ct, "cache-control": "no-cache", etag });
      return res.end(readFileSync(fp));
    }
    // images inside the transcript (pasted screenshots, tool-read charts) from omp's blob store
    if (req.method === "GET" && (m = url.pathname.match(/^\/api\/blob\/(t_[a-z0-9]+)\/([0-9a-f]{64})$/))) return serveBlob(res, m[1], m[2]);
    // a local file the session mentioned (image / text), for inline figures + file chips
    if (req.method === "GET" && (m = url.pathname.match(/^\/api\/file\/(t_[a-z0-9]+)$/))) return serveFile(res, m[1], url.searchParams.get("path") || "");
    if (req.method === "GET" && (m = url.pathname.match(/^\/task\/(t_[a-z0-9]+)$/))) { markOpened(m[1]); return send(res, 200, "text/html; charset=utf-8", DETAIL); }
    if (req.method === "GET" && (m = url.pathname.match(/^\/api\/task\/(t_[a-z0-9]+)$/))) {
      const events = readAllEvents();
      const t = findTask(m[1], events);
      describeSession(t);
      return t ? json(res, 200, { rev: events.length, running: running.has(t.id), ...queueState(t), task: t }) : json(res, 404, { ok: false, error: "no such task" });
    }
    if (req.method === "GET" && (m = url.pathname.match(/^\/artifact\/(t_[a-z0-9]+)\/(a_[a-z0-9]+)$/))) return serveArtifact(req, res, m[1], m[2]);
    if (url.pathname === "/favicon.ico") return send(res, 204, "text/plain", "");
    return json(res, 404, { ok: false, error: "not found" });
  } catch (err) {
    return json(res, 500, { ok: false, error: String(err && err.message || err) });
  }
});
// ---- transcript media: omp blobs + files the session mentioned ----
const BLOBS = join(homedir(), ".omp", "agent", "blobs");
const IMG_EXT = { "image/png": "png", "image/webp": "webp", "image/jpeg": "jpg", "image/gif": "gif" };
function serveBlob(res, taskId, hash) {
  const t = findTask(taskId);
  if (!t || !t.session || !existsSync(t.session)) return json(res, 404, { ok: false, error: "no session" });
  // only blobs this task's own transcript references
  let mime = null;
  for (const turn of parseSessionCached(t.session).turns) for (const b of turn.blocks) if (b.t === "image" && b.hash === hash) mime = b.mime;
  if (!mime) return json(res, 404, { ok: false, error: "image not in this session" });
  for (const name of [hash + "." + IMG_EXT[mime], hash]) {
    const fp = join(BLOBS, name);
    if (!existsSync(fp)) continue;
    res.writeHead(200, { "content-type": mime, "cache-control": "private, max-age=31536000, immutable", "x-content-type-options": "nosniff" });
    return res.end(readFileSync(fp));
  }
  return json(res, 404, { ok: false, error: "blob missing" });
}
// Reading arbitrary local files is the dangerous route, so it is fenced four ways:
// Host must be loopback (defeats DNS rebinding), the exact path string must
// appear in this task's transcript, the real path must sit under $HOME or /tmp
// with no dot-segment (no ~/.ssh, ~/.aws, ~/.git-credentials, ~/.omp), and only
// image/text extensions are served — never as HTML.
const FILE_CT = {
  png: "image/png", webp: "image/webp", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", svg: "image/svg+xml",
  md: 0, txt: 0, log: 0, csv: 0, tsv: 0, json: 0, jsonl: 0, yaml: 0, yml: 0, toml: 0, ini: 0, sql: 0,
  py: 0, sh: 0, js: 0, mjs: 0, ts: 0, tsx: 0, css: 0, html: 0, diff: 0, patch: 0, r: 0, go: 0, rs: 0,
};
const FILE_MAX = 8 * 1024 * 1024;
function mentionsPath(parsed, path) {
  // Match a complete path in decoded message text, not a suffix of a different
  // path, a prefix of another filename, or a fragment of a base64 image.
  const literal = path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const mention = new RegExp(`(?:^|[^\\w.@+~/\\-])${literal}(?![\\w@+~/\\-]|\\.[\\w.])`);
  return parsed.turns.some(turn => turn.blocks.some(b => mention.test(b.text || b.args || "")));
}
function serveFile(res, taskId, raw) {
  const t = findTask(taskId);
  if (!t || !t.session || !existsSync(t.session)) return json(res, 404, { ok: false, error: "no session" });
  if (!raw || raw.length > 1024 || raw.includes("\0")) return json(res, 400, { ok: false, error: "bad path" });
  const ext = extname(raw).slice(1).toLowerCase();
  if (!Object.hasOwn(FILE_CT, ext)) return json(res, 415, { ok: false, error: "file type not served" });
  let ent; try { ent = sessionCached(t.session); } catch (e) { return json(res, 500, { ok: false, error: "read failed: " + e.message }); }
  if (!mentionsPath(ent.parsed, raw)) return json(res, 403, { ok: false, error: "path not mentioned in this session" });
  const home = homedir();
  const abs = raw.startsWith("~/") ? join(home, raw.slice(2)) : isAbsolute(raw) ? raw : join(ent.parsed.cwd || home, raw);
  let rp; try { rp = realpathSync(abs); } catch { return json(res, 404, { ok: false, error: "no such file" }); }
  if (!Object.hasOwn(FILE_CT, extname(rp).slice(1).toLowerCase())) return json(res, 415, { ok: false, error: "file type not served" });
  const root = [home, "/tmp"].map((r) => { try { return realpathSync(r); } catch { return r; } }).find((r) => rp.startsWith(r + sep));
  if (!root || rp.slice(root.length + 1).split(sep).some((s) => s.startsWith("."))) return json(res, 403, { ok: false, error: "outside allowed roots" });
  let st; try { st = statSync(rp); } catch { return json(res, 404, { ok: false, error: "no such file" }); }
  if (!st.isFile()) return json(res, 404, { ok: false, error: "not a file" });
  if (st.size > FILE_MAX) return json(res, 413, { ok: false, error: "file too large" });
  const h = { "content-type": FILE_CT[ext] || "text/plain; charset=utf-8", "cache-control": "no-cache", "x-content-type-options": "nosniff", "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox" };
  res.writeHead(200, h);
  return res.end(readFileSync(rp));
}

// ---- auto-archive idle sessions ----
// "opened" = you loaded the task page; throttled so a reload storm is one event.
const _opened = new Map(); // taskId -> ms of last recorded open
function markOpened(id) {
  const now = Date.now();
  if (now - (_opened.get(id) || 0) < OPENED_THROTTLE_MS) return;
  if (!findTask(id)) return;
  _opened.set(id, now);
  appendEvent("viewer", { op: "update", id, opened: nowTs() });
}
function transcriptMs(t) {
  if (!t.session) return 0;
  try { return statSync(t.session).mtimeMs; } catch { return 0; }
}
function archiveSweep() {
  if (!(ARCHIVE_DAYS > 0)) return;
  const now = Date.now();
  const cutoff = now - ARCHIVE_DAYS * 86_400_000;
  for (const t of fold(readAllEvents()).tasks) {
    if (running.has(t.id)) continue;
    if (t.archived && t.status === "done") {
      // worked on again in a terminal after archiving -> back to Current sessions
      if (transcriptMs(t) > Date.parse(t.archived)) {
        appendEvent("archiver", { op: "update", id: t.id, status: "doing", archived: "" });
        appendEvent("archiver", { op: "log", id: t.id, text: "unarchived: transcript active again" });
      }
      continue;
    }
    if (t.status === "done" || t.status === "dropped") continue;
    if (!t.session && t.status !== "doing") continue; // roadmap backlog items are never auto-archived
    const last = Math.max(Date.parse(t.updated) || 0, Date.parse(t.opened || "") || 0, transcriptMs(t));
    if (last >= cutoff) continue;
    appendEvent("archiver", { op: "update", id: t.id, status: "done", archived: nowTs() });
    appendEvent("archiver", { op: "log", id: t.id, text: `archived: no activity for ${Math.floor((now - last) / 86_400_000)}d` });
  }
}
try { archiveSweep(); } catch (e) { console.error("archive sweep: " + e.message); }
setInterval(() => { try { archiveSweep(); } catch (e) { console.error("archive sweep: " + e.message); } }, ARCHIVE_SWEEP_MS).unref();

server.listen(PORT, HOST, () => {
  const port = server.address().port;
  console.log(`omp-board on http://${HOST}:${port}  (dir: ${root()})`);
  console.log(`tunnel:  ssh -L ${port}:localhost:${port} <this-box>  ->  http://localhost:${port}`);
});

server.on("error", (err) => {
  if (err && err.code === "EADDRINUSE") {
    console.error(`[board] port ${PORT} is already in use — another process holds ${HOST}:${PORT}.`);
    console.error(`[board] free it, or set TODO_BOARD_PORT to a different port and restart.`);
    process.exit(3);
  }
  console.error("[board] server error:", err && err.message || err);
  process.exit(1);
});

// ---- the page: client-side render from /api/board, edits POST to /api/edit ----
const PAGE = `<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>omp-board</title>
<link rel="stylesheet" href="/assets/board.css">
</head><body>
<header>
  <div class="mast">
    <span class="mark" aria-hidden="true"></span><h1>omp-board</h1>
    <span class="dot" id="dot" role="status">Connecting</span>
    <button class="khint" id="notifbtn" title="Desktop notifications when a session needs you">Desktop alerts</button>
    <button class="khint" id="idlebtn" title="Alert when a session finishes its turn">Turn alerts</button>
    <button class="khint" id="khbtn" title="Keyboard shortcuts">? Keys</button>
  </div>
</header>
<div id="toasts" aria-live="polite"></div>
<main>
  <div class="session-heading">
    <h2>Sessions <span id="sesscount">0</span></h2>
    <input id="search" type="search" placeholder="Search sessions or projects" aria-label="Search sessions, projects, prompts or IDs">
  </div>
  <div class="filters" aria-label="Filter sessions">
    <button data-filter="all" aria-pressed="true">All <span id="h-sess">0</span></button>
    <button data-filter="waiting" aria-pressed="false">Needs you <span id="h-wait">0</span></button>
    <button data-filter="live" aria-pressed="false">In terminal <span id="h-live">0</span></button>
    <button data-filter="running" aria-pressed="false">Running <span id="h-run">0</span></button>
  </div>
  <div class="grid" id="sesswrap"></div>

  <div class="sec"><h2>Roadmap</h2><span class="c" id="roadcount">0</span><span class="desc">future work &mdash; hit &#9654; to spin up a session</span></div>
  <div class="add">
    <input id="addt" placeholder="add to roadmap and press Enter" autocomplete="off">
    <select id="addp" title="priority"><option value="0">p0</option><option value="1">p1</option><option value="2" selected>p2</option><option value="3">p3</option></select>
    <button id="addb">Add</button>
  </div>
  <div class="road" id="roadwrap"></div>
  <div class="muted" id="roadempty" hidden>Roadmap is clear. Add future work above.</div>

  <details id="donebox"><summary></summary><div id="donewrap"></div></details>
  <div class="muted" id="empty" hidden>Nothing yet. Add a roadmap item above, or a session appends via append.mjs.</div>
</main>
<div id="ov" role="dialog" aria-modal="true" aria-label="Session workspace">
  <div id="ovbox">
    <div id="ovbar">
      <select id="split" aria-label="Add a session to split view"></select>
      <span id="pane-count" aria-live="polite"></span>
      <button id="ovx">Close all</button>
    </div>
    <div id="workspace">
      <div id="panes"></div>
      <div id="divider" role="separator" aria-label="Resize session columns" aria-orientation="vertical" aria-valuemin="30" aria-valuemax="70" aria-valuenow="50" tabindex="0" title="Drag to resize · Double-click to reset"></div>
    </div>
  </div>
</div>
<template id="pane-template">
  <section class="pane">
    <div class="pane-tools">
      <button class="pane-label" title="Rename session"></button>
      <a target="_blank" rel="noopener">New tab &#8599;</a>
      <button class="expand">Expand</button>
      <button class="close-pane" title="Close this session view">&#215;</button>
    </div>
    <iframe></iframe>
  </section>
</template>
<div id="kh"><div class="box">
  <h3>keyboard</h3>
  <table>
    <tr><td><kbd>j</kbd> <kbd>k</kbd></td><td>next / previous item</td></tr>
    <tr><td><kbd>o</kbd> / <kbd>&#8617;</kbd></td><td>open focused item</td></tr>
    <tr><td><kbd>r</kbd></td><td>run / resume focused</td></tr>
    <tr><td><kbd>esc</kbd></td><td>close overlay / help</td></tr>
    <tr><td><kbd>?</kbd></td><td>toggle this help</td></tr>
  </table>
</div></div>
<script>window.__BOOT__={statuses:${JSON.stringify(STATUSES)}};</script>
<script src="/assets/board.js"></script>
</body></html>`;

// ---- per-task detail page: header + append-only artifact timeline ----
const DETAIL = `<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>task</title>
<link rel="stylesheet" href="/assets/detail.css">
<link rel="stylesheet" href="/assets/vendor/katex.min.css">
</head><body>
<header>
  <div class="crumb"><a href="/" target="_top">&#8592; omp-board</a> <span class="khint" id="toolstog" title="expand/collapse reasoning (t)">reasoning: hidden</span> <span class="khint" id="khbtn" title="keyboard shortcuts">? keys</span></div>
  <h1 id="title">&hellip;</h1>
  <div class="meta" id="meta"></div>
  <details id="pending" open hidden>
    <summary id="pendingCount"></summary>
    <div id="pendingList"></div>
  </details>
</header>
<nav id="rail">
  <div id="railhd"><span>turns</span><span class="sp"></span><button id="railtog" title="collapse (m)">&#171;</button></div>
  <div id="raillist"></div>
  <div id="railresize" title="drag to resize sidebar"></div>
</nav>
<main>
  <div id="notes"></div>
  <div id="logbox"></div>
  <div id="review"></div>
  <textarea id="prompt" rows="2" placeholder="Message this session…" aria-label="Message this session" hidden></textarea>
</main>
<button id="capbtn" hidden>&#128230; artifacts (<span id="capn">0</span>)</button>
<dialog id="artdlg">
  <div class="dlgh"><b>artifacts</b><span class="sp"></span><button id="artclose">close</button></div>
  <div id="arts"></div>
</dialog>
<button id="selbtn">&#128172; comment</button>
<div id="bar">
  <span class="n" id="barn">0 comments</span>
  <span class="est" id="barest"></span>
  <label title="Cheaper: resumes from omp's own summary + your comments instead of the full transcript (some context lost)"><input type="checkbox" id="compact"> compact resume</label>
  <span class="sp"></span>
  <span id="barmsg"></span>
  <span class="kbd" title="send batch">&#8984;&#8617;</span>
  <button class="send now" id="sendNow" title="Interrupt the current task">Send now</button>
  <button class="send" id="send">Queue</button>
</div>
<div id="kh"><div class="box">
  <h3>keyboard</h3>
  <table>
    <tr><td><kbd>j</kbd> <kbd>k</kbd></td><td>next / previous turn</td></tr>
    <tr><td><kbd>g</kbd> <kbd>G</kbd></td><td>first / last turn</td></tr>
    <tr><td><kbd>c</kbd></td><td>comment on the turn in view</td></tr>
    <tr><td><kbd>m</kbd></td><td>collapse / expand turn rail</td></tr>
    <tr><td><kbd>t</kbd></td><td>expand / collapse reasoning</td></tr>
    <tr><td><kbd>&#8984;</kbd><kbd>&#8617;</kbd></td><td>send batch as prompt</td></tr>
    <tr><td><kbd>esc</kbd></td><td>blur field / close help</td></tr>
    <tr><td><kbd>?</kbd></td><td>toggle this help</td></tr>
  </table>
</div></div>
<div id="lb"><img id="lbimg" alt=""></div>
<dialog id="docov"><div class="dh"><b id="doct">artifact</b><span class="sp"></span><button id="docx">close</button></div><div id="docbody"></div></dialog>
<script src="/assets/vendor/katex.min.js"></script>
<script src="/assets/vendor/highlight.min.js"></script>
<script src="/assets/detail.js"></script>
</body></html>`;
