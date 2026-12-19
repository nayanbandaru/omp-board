#!/usr/bin/env node
// Concurrency smoke test: prove N sessions appending at once neither lose
// independent writes nor corrupt the log, and that the fold is deterministic
// last-writer-wins.
//
//   node smoke.mjs                 run the test
//   node smoke.mjs worker <k> <dir> <n>   (internal child)
import { mkdtempSync, mkdirSync, rmSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const SELF = fileURLToPath(import.meta.url);
const WORKERS = 4;
const UPDATES = 60; // per worker, to t_shared

// ---- child: hammer the board from one session ----
if (process.argv[2] === "worker") {
  const k = Number(process.argv[3]);
  process.env.TODO_BOARD_DIR = process.argv[4];
  const n = Number(process.argv[5]);
  const { append } = await import("./append.mjs");
  const mine = append(`w${k}`, "add", { title: `task from w${k}`, priority: k % 4 });
  for (let i = 0; i < n; i++) {
    append(`w${k}`, "update", { id: "t_shared", priority: k }); // contended field
    if (i % 7 === 0) append(`w${k}`, "note", { id: mine, text: `w${k} tick ${i}` });
  }
  append(`w${k}`, "update", { id: mine, status: "done" });
  process.exit(0);
}

// ---- orchestrator ----
const dir = mkdtempSync(join(tmpdir(), "board-smoke-"));
process.env.TODO_BOARD_DIR = dir;
const lib = await import("./lib.mjs");

// seed the shared task once (single creator), then unleash the workers.
lib.appendEvent("seed", { op: "add", id: "t_shared", title: "shared", priority: 0 });

const kids = [];
for (let k = 0; k < WORKERS; k++) {
  kids.push(new Promise((res) => {
    const c = spawn(process.execPath, [SELF, "worker", String(k), dir, String(UPDATES)], { stdio: "inherit" });
    c.on("exit", (code) => res(code));
  }));
}
const codes = await Promise.all(kids);

let fails = 0;
const ok = (name, cond, extra = "") => { console.log(`${cond ? "PASS" : "FAIL"}  ${name}${extra ? "  " + extra : ""}`); if (!cond) fails++; };

ok("all workers exited 0", codes.every((c) => c === 0), `codes=${codes}`);

// every raw event line must parse (no interleave corruption across writers)
let totalLines = 0, badLines = 0;
for (const f of readdirSync(lib.eventsDir())) {
  for (const line of readFileSync(join(lib.eventsDir(), f), "utf8").split("\n")) {
    if (!line.trim()) continue;
    totalLines++;
    try { JSON.parse(line); } catch { badLines++; }
  }
}
ok("no torn/corrupt event lines", badLines === 0, `lines=${totalLines} bad=${badLines}`);

// expected line count: seed(1) + per worker [add 1 + updates + notes ceil(n/7) + final 1]
const notesPerWorker = Math.ceil(UPDATES / 7);
const expected = 1 + WORKERS * (1 + UPDATES + notesPerWorker + 1);
ok("no lost appends (count)", totalLines === expected, `got=${totalLines} want=${expected}`);

const board = lib.fold(lib.readAllEvents());
const byId = Object.fromEntries(board.tasks.map((t) => [t.id, t]));

// every worker's own task survived and reached its final independent state
let indep = true;
for (let k = 0; k < WORKERS; k++) {
  const t = board.tasks.find((t) => t.origin_session === `w${k}` && t.id !== "t_shared");
  if (!t || t.status !== "done") { indep = false; }
}
ok("independent writes preserved (each worker task = done)", indep, `tasks=${board.tasks.length}`);

// LWW: shared.priority == priority of the globally last-sorted update event
const evs = lib.readAllEvents().filter((e) => e.id === "t_shared" && e.priority !== undefined);
const lastWinner = evs[evs.length - 1];
ok("shared task follows last-writer-wins", byId.t_shared && byId.t_shared.priority === Number(lastWinner.priority),
  `board=${byId.t_shared && byId.t_shared.priority} winner=${lastWinner && lastWinner.priority}`);

// fold is deterministic: two rebuilds are byte-identical
const a = JSON.stringify(lib.fold(lib.readAllEvents()));
const b = JSON.stringify(lib.fold(lib.readAllEvents()));
ok("fold is deterministic", a === b);

// artifacts fold cleanly: attach an artifact and confirm it lands on its task
lib.appendEvent("w0", { op: "attach", id: byId.t_shared.id, art: "a_smoke", kind: "output", title: "t", format: "text", file: "x/a_smoke.txt", bytes: 3 });
const t2 = lib.fold(lib.readAllEvents()).tasks.find((t) => t.id === "t_shared");
ok("attach op folds onto the task", Array.isArray(t2.artifacts) && t2.artifacts.some((a) => a.art === "a_smoke"),
  `artifacts=${t2.artifacts.length}`);

// A bad record must not hide the rest of the board or make a task writable
// outside the per-task directories.
const beforeTorn = JSON.stringify(lib.fold(lib.readAllEvents()));
writeFileSync(join(lib.eventsDir(), "torn.log"), 'null\n{"op":"add","id":"../invalid"}\n{"op":');
ok("bad records do not affect existing tasks", JSON.stringify(lib.fold(lib.readAllEvents())) === beforeTorn);

// Exercise real HTTP requests with no access to a user's omp executable or files.
const server = spawn(process.execPath, [fileURLToPath(new URL("./server.mjs", import.meta.url))], {
  env: { ...process.env, HOME: dir, TODO_BOARD_PORT: "0", TODO_BOARD_ARCHIVE_DAYS: "0", OMP_BIN: join(dir, "absent") },
  stdio: ["ignore", "pipe", "inherit"],
});
try {
  const [banner] = await Promise.race([
    once(server.stdout, "data"),
    once(server, "exit").then(() => { throw new Error("server exited before listening"); }),
  ]);
  const base = banner.toString().match(/http:\/\/127\.0\.0\.1:\d+/)[0];
  const post = (route, data, origin = base) => fetch(base + "/api/" + route, {
    method: "POST", headers: { origin, "content-type": "application/json" }, body: JSON.stringify(data),
  });
  const taskId = "t_shared";
  const changes = { edits: [{ op: "update", id: taskId, title: "not applied" }] };
  ok("writes from another local origin are rejected", (await post("edit", changes, "http://localhost:9999")).status === 403);
  changes.edits.push({ op: "drop" });
  ok("invalid batches leave prior edits unapplied", (await post("edit", changes)).status === 400 &&
    lib.fold(lib.readAllEvents()).tasks.find(t => t.id === taskId).title === "shared");
  const failure = await post("spawn", { taskId });
  const result = await failure.json();
  ok("missing executable releases the slot and leaves task status alone", failure.status === 500 &&
    !result.spawning.includes(taskId) && result.board.tasks.find(t => t.id === taskId).status === "todo");

  const path = join(dir, "sessions", "review.jsonl");
  const sibling = join(dir, "sessions-old", "review.jsonl");
  mkdirSync(join(dir, "sessions"), { recursive: true });
  mkdirSync(join(dir, "sessions-old"));
  writeFileSync(sibling, "{}\n");
  ok("a sibling with the same directory prefix is not a session root", (await post("import-session", { taskId, path: sibling })).status === 400);
  writeFileSync(join(dir, "sample.txt"), "preview");
  const message = content => JSON.stringify({ type: "message", message: { role: "assistant", content } });
  writeFileSync(path, message("nested/sample.txt and sample.txt.bak"));
  await post("import-session", { taskId, path });
  const preview = base + "/api/file/" + taskId + "?path=sample.txt";
  ok("partial file mentions are not authorized", (await fetch(preview)).status === 403);
  writeFileSync(path, message("See `sample.txt`."));
  ok("an exact file mention becomes readable on update", (await (await fetch(preview)).text()) === "preview");

  const review = { taskId, prompt: "Audit the orchard" };
  const warning = await (await post("review", review)).json();
  ok("offline prompt requires consent before launch", warning.code === 409 && warning.confirmation && warning.error.includes("fork"));
  const compact = await (await post("review", { ...review, compact: true, confirmation: warning.confirmation })).json();
  ok("full resume consent cannot authorize compact resume", compact.code === 409 && compact.error.includes("Compact"));
  ok("confirmed background send reaches the executable", (await post("review", { ...review, confirmation: warning.confirmation })).status === 500);
  const resume = await (await post("spawn", { taskId })).json();
  ok("card resume asks before a possible fork", resume.code === 409 && resume.confirmation);

  const { enqueue, deliver, pending } = await import("./inbox.mjs");
  const file = (await (await fetch(base + "/api/task/" + taskId)).json()).task.session;
  const task = async () => (await (await fetch(base + "/api/task/" + taskId)).json());
  mkdirSync(join(dir,"live"), { recursive: true });
  const heartbeat = (ts, queue=true) => writeFileSync(join(dir,"live",taskId+".json"),JSON.stringify({ file, ts, pid:process.pid, queue, busy:true }));
  heartbeat(Date.now());
  const terminalId = enqueue(taskId, { origin:"terminal", mode:"queue", file, text:"Check stock" });
  const queued = await post("review", review);
  const immediate = await post("review", { taskId, mode:"now", comments:[{ turn:0, text:"Stop counting" }] });
  const state = await task();
  ok("live queue separates prompt origins and prioritizes steering", queued.status === 202 && immediate.status === 202 &&
    state.pending[0].mode === "now" && state.pending[0].text === "Stop counting" &&
    state.pending.some(p => p.origin === "terminal" && p.text === "Check stock") &&
    state.pending.some(p => p.origin === "board" && p.text === review.prompt));
  const cancel = id => post("cancel-prompt", {taskId, id});
  const [claimed, cancelled] = [pending(taskId)[0], pending(taskId).find(m => m.id === terminalId)];
  ok("cancel removes exactly one item and rejects stale or invalid IDs", (await cancel(terminalId)).ok &&
    (await cancel(terminalId)).status === 409 && (await cancel("../review.jsonl")).status === 409 &&
    (await task()).pending.length === 2);
  let received = "";
  await deliver(taskId, cancelled, text => { received=text; });
  ok("a cancelled prompt cannot be delivered", !received);
  await deliver(taskId, claimed, async text => {
    received = text;
    ok("cancellation loses cleanly after a claim", (await cancel(claimed.id)).status === 409);
  });
  ok("steering delivers the formatted review, not the preview", received.includes("turn 0") && received.includes("Stop counting"));
  const waiting = pending(taskId)[0];
  await deliver(taskId, waiting, async () => { throw new Error("not accepted"); }).catch(e => { if (e.message !== "not accepted") throw e; });
  heartbeat(Date.now()-20000);
  ok("failed admission survives a stale terminal without auto-forking", (await task()).pending[0]?.waiting &&
    (await post("review", review)).status === 409 && (await cancel(waiting.id)).ok);
  heartbeat(Date.now(), false);
  ok("legacy links cannot silently turn steering into a follow-up", (await post("review", { ...review, mode:"now" })).status === 409 && !pending(taskId).length);

  const auto = "t_auto";
  const autoFile = join(dir, "sessions", "auto.jsonl");
  lib.appendEvent("hook", { op: "add", id: auto, session: autoFile, autoTitle: true, project: "orchard", title: "New session in orchard" });
  const card = async () => (await (await fetch(base + "/api/board")).json()).board.tasks.find(t => t.id === auto);
  ok("new sessions identify the project before the first prompt", (await card()).title === "New session in orchard");
  const firstPrompt = lib.promptSummary("<system-reminder>ignore</system-reminder> Check the harvest");
  lib.appendEvent("hook", { op: "update", id: auto, firstPrompt });
  ok("first prompt names the card before transcript creation", (await card()).title === "Check the harvest");
  writeFileSync(join(dir,"live",auto+".json"),JSON.stringify({ file:autoFile, ts:Date.now(), pid:process.pid, queue:true, busy:true }));
  ok("live terminal accepts prompts before the transcript is flushed", (await post("review", {taskId:auto, prompt:"Check rainfall"})).status === 202 &&
    pending(auto)[0]?.text === "Check rainfall");
  writeFileSync(autoFile, '{"type":"title","title":"Harvest report"}\n{"type":"session","title":"Older title"}\n');
  ok("omp title replaces the prompt without another board event", (await card()).title === "Harvest report");
  await post("edit", { edits: [{ op: "update", id: auto, title: "My harvest" }] });
  writeFileSync(autoFile, '{"type":"title_change","title":"Later name"}\n');
  ok("manual names survive later omp title changes", (await card()).title === "My harvest");
} finally {
  server.kill();
  rmSync(dir, { recursive: true, force: true });
}
console.log(fails === 0 ? "\nALL PASS" : `\n${fails} FAILURE(S)`);
process.exit(fails === 0 ? 0 : 1);
