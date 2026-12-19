// omp-board session hook (the orchestration layer).
//
// Lives in the repo at hooks/pre/board.js; install.sh puts a one-line shim at
// ~/.omp/agent/hooks/pre/board.js that re-exports it, so every omp session
// loads it and this file can find the rest of the repo next to itself.
// Sessions pick up existing cards by transcript. New cards are explicit
// (/board add) unless installed with --auto or TODO_BOARD_AUTOSESSION=1. Workers get
// their task from TODO_BOARD_TASK. No session auto-closes a task.
// The hook also injects the backlog, reports waiting states and delivers
// browser reviews directly to the linked terminal.
//
// EVERY handler is wrapped so a board failure can never break a session.
import { createHash } from "node:crypto";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { readFileSync, writeFileSync, renameSync, unlinkSync, mkdirSync, realpathSync } from "node:fs";

// where lib.mjs/attach.mjs live: TODO_BOARD_CODE, else two levels up from this
// file (hooks/pre/ -> repo root). Data dir is lib's own TODO_BOARD_DIR.
const BOARD_DIR = process.env.TODO_BOARD_CODE || resolve(dirname(realpathSync(fileURLToPath(import.meta.url))), "..", "..");
const AUTOCAP = process.env.TODO_BOARD_AUTOCAP === "1";         // auto-attach notable tool outputs
const CAP_MIN = Number(process.env.TODO_BOARD_AUTOCAP_MIN || 400); // min chars to auto-capture
const PINNED = /^t_[a-z0-9]+$/.test(process.env.TODO_BOARD_TASK || "") ? process.env.TODO_BOARD_TASK : null;

let _lib = null;
const inbox = () => import(pathToFileURL(join(BOARD_DIR, "inbox.mjs")).href);
async function lib() {
  if (!_lib) _lib = await import(pathToFileURL(join(BOARD_DIR, "lib.mjs")).href);
  return _lib;
}
async function attachFn() {
  return (await import(pathToFileURL(join(BOARD_DIR, "attach.mjs")).href)).attach;
}

// A session may not have a transcript yet. Never register a shared "default" card.
function keyOf(ctx) {
  try { return ctx.sessionManager.getSessionFile() || ""; } catch { return ""; }
}
function sessionKey(file) {
  // Derive a STABLE id from the session's own UUID, not its filesystem path, so
  // a session omp moves/renames (e.g. -tmp -> permanent) keeps ONE task id
  // instead of orphaning the old card and spawning a duplicate.
  const b = basename(String(file));
  const um = b.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);
  return um ? um[1].toLowerCase() : file;
}
function initState(file, key, { appendEvent, fold, readAllEvents }, auto, cwd) {
  const h = createHash("sha1").update(key).digest("hex");
  const sess = "s_" + h.slice(0, 6), autoId = "t_" + h.slice(0, 8);
  const st = { sess, taskId: PINNED };
  if (PINNED) {
    appendEvent(sess, { op: "update", id: PINNED, owner: sess, status: "doing", waiting: "", waitText: "", waitSince: "" });
  } else if (file) {
    const events = readAllEvents();
    const tasks = fold(events).tasks;
    // A session can switch cards. Resume its last explicit binding, not the
    // first card created with that transcript.
    const latest = events.findLast((e) => e.session === file);
    const hit = (latest && tasks.find((t) => t.id === latest.id && t.session === file))
      || tasks.find((t) => t.session === file)
      || tasks.find((t) => t.id === autoId);
    if (hit) {
      st.taskId = hit.id;
      st.boundPath = hit.session;
      st.needsPrompt = hit.autoTitle && !hit.firstPrompt;
      if (hit.waiting) st.waitKey = hit.waiting + "\u0000" + hit.waitText;
    } else if (auto) {
      const project = cwd ? basename(cwd) : "";
      appendEvent(sess, { op: "add", id: autoId, project, autoTitle: true,
        title: project ? `New session in ${project}` : "New session",
        status: "doing", priority: 1, session: file, archived: "" });
      st.taskId = autoId; st.boundPath = file; st.needsPrompt = true;
    }
  }
  return st;
}

// The prompt is available before omp flushes the first message to disk.
// Save it separately so it cannot overwrite a rename from the browser.
async function autoRefresh(ctx, st, prompt) {
  if (!st.taskId || PINNED) return;
  const cur = keyOf(ctx);
  if (!cur) return;
  const { appendEvent, promptSummary } = await lib();
  if (cur !== st.boundPath) {
    appendEvent(st.sess, { op: "update", id: st.taskId, session: cur });
    st.boundPath = cur;
  }
  if (st.needsPrompt && prompt) {
    const firstPrompt = promptSummary(prompt);
    if (firstPrompt) {
      appendEvent(st.sess, { op: "update", id: st.taskId, firstPrompt });
      st.needsPrompt = false;
    }
  }
}

async function boardSnapshot() {
  const { fold, readAllEvents } = await lib();
  return fold(readAllEvents());
}
function taskLine(t) {
  return `${t.status === "done" ? "[x]" : t.status === "doing" ? "[~]" : t.status === "blocked" ? "[!]" : "[ ]"} ${t.title} (p${t.priority}${t.owner ? " @" + t.owner : ""}) ${t.id}`;
}

export function autoBoard(pi) {
  return register(pi, process.env.TODO_BOARD_AUTOSESSION !== "0");
}

export default function board(pi) {
  return register(pi, process.env.TODO_BOARD_AUTOSESSION === "1");
}

function register(pi, auto) {
  const log = (m) => { try { pi.logger.info(`[omp-board] ${m}`); } catch {} };
  const states = new Map();
  const state = async (ctx) => {
    const file = keyOf(ctx), key = sessionKey(file);
    const L = await lib();
    // An explicit claim can precede creation of the first transcript file.
    if (file && !states.has(key) && states.get("")?.taskId) {
      states.set(key, states.get(""));
      states.delete("");
    }
    if (!states.has(key)) states.set(key, initState(file, key, L, auto && ctx.agent?.kind !== "sub", ctx.cwd));
    return states.get(key);
  };

  // eagerly bind on session start
  pi.on("session_start", async (_e, ctx) => {
    try {
      const st = await state(ctx);
      await autoRefresh(ctx, st);
      log(st.taskId ? `session owns task ${st.taskId}` : "session board-aware (no task owned)");
      startLink(ctx, st);
    } catch (e) { log("start: " + e.message); }
  });

  // ---- terminal link: presence heartbeat + board-review inbox ----
  // An interactive (tui) main session bound to a card heartbeats
  // <board>/live/<task>.json; the board then delivers reviews here, into THIS
  // terminal, as a user message (instead of `omp -p --resume`, which forks the
  // transcript while the terminal holds it open). Board-spawned runs
  // (TODO_BOARD_TASK) and subagents never link.
  let link = null;
  const stopLink = () => {
    const old = link;
    if (!old) return;
    link = null;
    try { old.owner.clearTimer(old.timer); } catch (e) { log("timer: " + e.message); }
    if (old.widget) old.ctx.ui.setWidget("board-queue", undefined);
    if (!old.live) return;
    try {
      const record = JSON.parse(readFileSync(old.live, "utf8"));
      if (record.pid === process.pid && record.file === old.file) unlinkSync(old.live);
    } catch (e) { if (e.code !== "ENOENT") log("unlink: " + e.message); }
  };
  const linkTick = async (active) => {
    const [L, Q] = await Promise.all([lib(), inbox()]);
    if (link !== active) return;
    const { id, file, sess } = active;
    if (keyOf(active.ctx) !== file) return stopLink();
    const root = L.root();
    if (!active.live) {
      mkdirSync(join(root, "live"), { recursive: true });
      active.live = join(root, "live", id + ".json");
    }
    const busy = !active.ctx.isIdle();
    if (active.busy !== busy || Date.now() - active.beat >= 3000) {
      const tmp = active.live + "." + process.pid;
      writeFileSync(tmp, JSON.stringify({ pid: process.pid, file, ts: Date.now(), queue: true, busy }));
      renameSync(tmp, active.live);
      active.busy = busy;
      active.beat = Date.now();
    }
    if (active.draining) return;
    const items = linkedItems(Q, active);
    showQueue(active, items);
    const next = items[0];
    if (!next || (next.mode !== "now" && (busy || active.ctx.hasPendingMessages()))) return;
    active.draining = true;
    try {
      // Explicit modes return on admission, not at the end of the entire
      // run. A later steer must still be able to interrupt that run.
      const sent = await Q.deliver(id, next, text => pi.sendUserMessage(text, {
        deliverAs: next.mode === "now" ? "steer" : "followUp",
      }));
      if (sent) L.appendEvent(sess, { op: "log", id, text: `${next.origin || "board"} ${next.mode === "now" ? "steer" : "prompt"} accepted by terminal` });
    } finally { active.draining = false; }
  };
  const linkedItems = (Q, active) => Q.pending(active.id).filter(m => !m.file || sessionKey(m.file) === sessionKey(active.file));
  const shortId = item => item.id.split("_")[1].slice(0, 8);
  const queueLine = m => {
    const text = (m.preview || m.text).replace(/[\x00-\x1f\x7f-\x9f]/g, " ").slice(0, 72);
    return `${shortId(m)} · ${m.origin || "board"} · ${m.mode === "now" ? "now" : "queued"} · ${text}`;
  };
  const showQueue = (active, items) => {
    const key = items.map(m => m.id).join(",");
    if (key === active.widget) return;
    const lines = items.slice(0, 3).map(queueLine);
    if (items.length) lines.push(`${items.length} pending · /board cancel <id> · /board now <message>`);
    active.ctx.ui.setWidget("board-queue", items.length ? lines : undefined);
    active.widget = key;
  };
  const startLink = (ctx, st) => {
    if (ctx.mode !== "tui" || ctx.agent?.kind === "sub" || PINNED) return;
    const file = keyOf(ctx);
    if (link && link.id === st.taskId && link.file === file) { link.ctx = ctx; return; }
    stopLink();
    if (!st.taskId || !file) return;
    const active = { ctx, owner: ctx, file, id: st.taskId, sess: st.sess, widget: "" };
    const tick = () => linkTick(active).catch((e) => log("link: " + e.message));
    active.timer = ctx.setInterval(tick, 750);
    link = active;
    tick();
  };

  // omp exposes only a boolean for its native pending messages. Hold busy
  // text in the shared queue until admission; leave commands and media native.
  pi.on("input", async (event, ctx) => {
    const active = link;
    if (!active || event.source !== "interactive" || ctx.mode !== "tui" || ctx.agent?.kind === "sub" ||
        keyOf(ctx) !== active.file || event.images?.length) return;
    const text = event.text.trim();
    const cmd = /^\/board\s+(queue|now|cancel)(?:\s+([\s\S]*))?$/.exec(text);
    if (!cmd && (!text || /^(?:[\/!#?]|->|=>)/.test(text) || /<(?:SEC|IMG|ATT|VID|AUD|MDL)\b|\$\$(?:SEC|IMG|ATT|VID|AUD|MDL)\d+\$\$/.test(text))) return;
    try {
      const Q = await inbox();
      if (link !== active || keyOf(ctx) !== active.file) return;
      const items = linkedItems(Q, active);
      if (cmd?.[1] === "cancel") {
        const matches = items.filter(m => shortId(m) === cmd[2]);
        const removed = matches.length === 1 && Q.cancel(active.id, matches[0].id);
        ctx.ui.notify(removed ? "Cancelled pending prompt" : "Use /board cancel <pending id>", removed ? "info" : "warning");
      } else if (cmd && !cmd[2]) {
        ctx.ui.notify(cmd[1] === "queue" ? items.map(queueLine).join("\n") || "No pending prompts" : "Use /board now <message>", "info");
      } else {
        if (!cmd && ctx.isIdle() && !items.length && !active.draining) return;
        const mode = cmd?.[1] === "now" ? "now" : "queue";
        Q.enqueue(active.id, { text: cmd ? cmd[2] : text, file: active.file, origin: "terminal", mode });
      }
      linkTick(active).catch(e => log("queue: " + e.message));
      return { handled: true };
    } catch (e) {
      log("input: " + e.message);
      if (cmd) { ctx.ui.notify("Queue failed: " + e.message, "error"); return { handled: true }; }
    }
  });

  // inject the live backlog into context every turn
  pi.on("before_agent_start", async (event, ctx) => {
    try {
      const st = await state(ctx);
      await autoRefresh(ctx, st, event.prompt);
      startLink(ctx, st);
      const b = await boardSnapshot();
      const open = b.tasks.filter((t) => t.status !== "done" && t.status !== "dropped");
      const mine = st.taskId ? b.tasks.find((t) => t.id === st.taskId) : null;
      const lines = [];
      lines.push("📋 omp-board — shared backlog of outstanding roadmap items.");
      if (mine) {
        lines.push(`YOUR TASK: ${taskLine(mine)}`);
        if (mine.notes) lines.push(`  human notes: ${mine.notes}`);
        if (mine.artifacts && mine.artifacts.length) lines.push(`  artifacts attached: ${mine.artifacts.length}`);
      }
      // Automatic session previews belong on the board, not in unrelated prompts.
      const rest = open.filter((t) => t.id !== st.taskId && !t.autoTitle);
      if (rest.length) {
        lines.push(`OPEN ITEMS (${rest.length}):`);
        for (const t of rest.slice(0, 8)) lines.push("  " + taskLine(t));
      } else if (!mine) {
        lines.push("(backlog empty)");
      }
      lines.push(mine
        ? "Report with /board note|log|attach|done|block. Attach reasoning/outputs so they show on the task page."
        : "This is a backlog, not a session log — only record OUTSTANDING work. Surface a new roadmap item with /board add <title>, or pick one up with /board claim <id>.");
      return { message: { customType: "board", attribution: "omp-board", display: "📋 board synced", content: [{ type: "text", text: lines.join("\n") }] } };
    } catch (e) { log("inject: " + e.message); }
  });

  // opt-in: auto-attach notable tool outputs — only when this session owns a task
  pi.on("tool_result", async (event, ctx) => {
    if (!AUTOCAP || event.isError) return;
    try {
      const st = await state(ctx);
      if (!st.taskId) return;
      const text = (event.content || []).filter((c) => c && c.type === "text").map((c) => c.text).join("\n");
      if (!text || text.length < CAP_MIN) return;
      const attach = await attachFn();
      attach(st.sess, st.taskId, "output", `${event.toolName} output`, { body: text, format: "text" });
    } catch (e) { log("autocap: " + e.message); }
  });
  // No shutdown mutation of status: the backlog is a curated list of outstanding
  // items; sessions never auto-close or auto-drop tasks. Resolve items
  // deliberately (/board done|block, or from the browser).

  // "waiting on you" signal for the board's alerts: a tool approval prompt, an
  // `ask` question, or a finished turn. Main agent only (subagents never prompt
  // the operator). Written only on change, so a busy session stays quiet.
  const wait = async (ctx, kind, text) => {
    try {
      if (ctx && ctx.agent && ctx.agent.kind === "sub") return;
      const st = await state(ctx);
      if (!st.taskId) return;
      const key = kind ? kind + "\u0000" + text : "";
      if ((st.waitKey || "") === key) return;
      const { appendEvent, nowTs } = await lib();
      appendEvent(st.sess, { op: "update", id: st.taskId, waiting: kind || "", waitText: kind ? String(text || "").slice(0, 300) : "", waitSince: kind ? nowTs() : "" });
      st.waitKey = key;
    } catch (e) { log("wait: " + e.message); }
  };
  const askText = (input) => {
    const q = input && Array.isArray(input.questions) ? input.questions : [];
    return q.map((x) => x && x.question).filter(Boolean).join(" · ") || "the agent asked a question";
  };
  pi.on("tool_approval_requested", async (e, ctx) => { await wait(ctx, "approval", `approve ${e.toolName || "tool"}${e.reason ? ": " + e.reason : ""}`); });
  pi.on("tool_approval_resolved", async (_e, ctx) => { await wait(ctx, "", ""); });
  pi.on("tool_call", async (e, ctx) => { if (e && e.toolName === "ask") await wait(ctx, "question", askText(e.input)); });
  pi.on("tool_execution_end", async (e, ctx) => { if (e && e.toolName === "ask") await wait(ctx, "", ""); });
  pi.on("agent_start", async (_e, ctx) => { await wait(ctx, "", ""); });
  pi.on("agent_end", async (_e, ctx) => { await wait(ctx, "idle", "finished its turn — waiting for your next prompt"); });
  pi.on("session_shutdown", async (_e, ctx) => {
    const key = sessionKey(keyOf(ctx));
    if (ctx.agent?.kind !== "sub") stopLink();
    if (states.has(key)) await wait(ctx, "", "");
    states.delete(key);
  });

  // /board <sub> [args] — report + attach from inside a session
  pi.registerCommand("board", {
    description: "omp-board: queue|now|cancel|list|add|claim|note|log|attach|figure|status|task|done|block",
    handler: async (args, ctx) => {
      const say = async (t) => { try { await pi.sendMessage({ role: "user", content: [{ type: "text", text: t }] }); } catch {} };
      try {
        const st = await state(ctx);
        const { appendEvent, fold, readAllEvents, genId, STATUSES } = await lib();
        const parts = String(args || "").trim().split(/\s+/);
        const sub = parts.shift();
        const rest = parts.join(" ");
        const board = () => fold(readAllEvents());
        const needTask = () => { if (!st.taskId) { say("board: you don't own a task yet — /board add <title> to record a new item, or /board claim <id> to pick one up"); return true; } return false; };

        // list — always available (default action too)
        if (!sub || sub === "list") {
          const open = board().tasks.filter((t) => t.status !== "done" && t.status !== "dropped");
          return say("board (" + open.length + " open):\n" + (open.map(taskLine).join("\n") || "  (backlog empty)") + (st.taskId ? `\n(you = ${st.taskId})` : ""));
        }
        // Bind immediately: a review can arrive before the next agent turn.
        if (sub === "add" || sub === "claim") {
          const adding = sub === "add";
          if (adding && !rest) return say("board: usage /board add <title>");
          const id = adding ? genId() : rest;
          if (!/^t_[a-z0-9]+$/.test(id)) return say("board: usage /board claim t_xxxxxxxx");
          if (!adding && !board().tasks.some((t) => t.id === id)) return say(`board: no such task ${id}`);
          const event = adding
            ? { op: "add", id, title: rest, status: "todo", priority: 1 }
            : { op: "update", id, status: "doing", archived: "", waiting: "", waitText: "", waitSince: "" };
          const file = keyOf(ctx);
          if (file && !PINNED) event.session = file;
          if (st.waitKey && st.taskId !== id) await wait(ctx, "", "");
          appendEvent(st.sess, { ...event, owner: st.sess });
          st.taskId = id; st.boundPath = event.session; st.needsPrompt = false; st.waitKey = "";
          startLink(ctx, st);
          return say(adding ? `board: added ${id} — ${rest}` : `board: claimed ${id}`);
        }
        // everything below mutates the session's own task
        if (needTask()) return;
        if (sub === "status" || sub === "block" || ["todo", "doing", "blocked", "done"].includes(sub)) {
          const s = sub === "status" ? rest : sub === "block" ? "blocked" : sub;
          if (!STATUSES.includes(s)) return say("board: usage /board status <todo|doing|blocked|done|dropped>");
          appendEvent(st.sess, { op: "update", id: st.taskId, status: s });
          return say(`board: status -> ${s}`);
        }
        if (sub === "note") { appendEvent(st.sess, { op: "note", id: st.taskId, text: rest }); return say("board: note saved"); }
        if (sub === "log") { appendEvent(st.sess, { op: "log", id: st.taskId, text: rest }); return say("board: logged"); }
        if (sub === "task") {
          if (!rest) return say("board: usage /board task <new title>");
          appendEvent(st.sess, { op: "update", id: st.taskId, title: rest });
          st.needsPrompt = false;
          return say(`board: title -> ${rest}`);
        }
        if (sub === "figure" || sub === "fig") {
          const sp = rest.indexOf(" ");
          const path = (sp < 0 ? rest : rest.slice(0, sp)).trim();
          const caption = sp < 0 ? "" : rest.slice(sp + 1).trim();
          if (!path) return say("board: usage /board figure <path.png> [caption]");
          const ex = (path.split(".").pop() || "").toLowerCase();
          if (!/^(png|webp|jpg|jpeg|gif|svg)$/.test(ex)) return say("board: /board figure needs an image (png/webp/jpg/gif/svg)");
          const attach = await attachFn();
          const { art } = attach(st.sess, st.taskId, "figure", caption || basename(path), { bodyBuf: readFileSync(path), format: ex });
          return say(`board: figure ${art} attached — ${caption || basename(path)}`);
        }
        if (sub === "attach") {
          const [path, kind] = rest.split(/\s+/);
          if (!path) return say("board: usage /board attach <path> [kind]");
          const attach = await attachFn();
          const ex = (path.split(".").pop() || "").toLowerCase();
          if (/^(png|webp|jpg|jpeg|gif|svg)$/.test(ex)) {
            const { art } = attach(st.sess, st.taskId, "figure", basename(path), { bodyBuf: readFileSync(path), format: ex });
            return say(`board: figure ${art} attached to ${st.taskId}`);
          }
          const body = readFileSync(path, "utf8");
          const fmt = /\.html?$/.test(path) ? "html" : /\.md$/.test(path) ? "md" : /\.json$/.test(path) ? "json" : "text";
          const { art } = attach(st.sess, st.taskId, kind || "output", basename(path), { body, format: fmt });
          return say(`board: attached ${art} to ${st.taskId}`);
        }
        return say(`board: unknown subcommand '${sub}' — try list|add|claim|note|log|attach|figure|status|task|done|block`);
      } catch (e) { return say("board error: " + e.message); }
    },
  });
}
