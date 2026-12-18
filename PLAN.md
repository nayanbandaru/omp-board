# omp-board — shared, persistent task board for concurrent omp sessions

A single always-on board that every omp session writes to, that you review/edit
in a browser, and that each session reads back. Event-sourced truth, one
localhost server as the surface, one omp hook that binds each session to a task.

## Why it's built this way

- **Event-sourced, one writer per file.** Truth is `events/<session>.log` —
  append-only, exactly one writer per file ⇒ no locks, no corruption, natural
  attribution. Canonical state = `fold(all events)`, a pure deterministic
  field-level last-writer-wins over `ts, file, line`. There is **no cache file**;
  the server folds live on every request (cheap: a few hundred lines).
- **Local review surface.** A zero-dependency Node HTTP server serves the
  board, answers state polls, and records human edits on the `human` segment.
- **The orchestration is a hook, not a daemon.** Coordination doesn't need an
  always-on brain — each session loads one omp hook that binds it to a board
  task, injects the board into its context each turn, and lets it report/attach.
  The shared log + per-session hook *is* the coordination.

## Topology

```
  omp session A ─┐  append own segment          ┌─ reads board each turn (hook)
  omp session B ─┤  events/<sess>.log           │  reports status/notes/artifacts
  omp session C ─┼─►  (append-only, 1 writer)  ─┤
  omp session D ─┘        │                      └─ /board commands
                          ▼
                 fold(readAllEvents())  ◄── server.mjs (systemd --user, :8787)
                          │                    ├─ GET /            board app
                          ▼                    ├─ GET /api/board   live state
                    your browser  ────────────►├─ POST /api/edit   human edits
                    (SSH -L tunnel)            ├─ GET /task/<id>   detail page
                                               └─ GET /artifact/…  reasoning/outputs
```

## Files

```
~/omp-board/
  lib.mjs        core: paths, appendEvent, readAllEvents, fold (+ artifacts), genId
  append.mjs     session write helper: add|update|note|drop
  attach.mjs     attach an artifact (reasoning/output/log/html) to a task
  server.mjs     the surface: localhost HTTP server + board app + task pages
  show.mjs       headless terminal view (node show.mjs [--watch])
  smoke.mjs      concurrency + fold + artifact regression test
  events/<sess>.log     one append-only segment per session (truth)
  artifacts/<taskId>/…  artifact bodies (pointers live in the event log)

~/.config/systemd/user/omp-board.service    persistence (install.sh --systemd)
~/.omp/agent/hooks/pre/board.js              shim -> hooks/pre/board.js (install.sh)
```

## Data model

Tasks include the title, status, priority, ownership, notes, log, artifacts,
session path, activity timestamps, waiting state and manual rank. `FIELDS`
in `lib.mjs` defines the fields carried by `add` and `update`.

- `STATUSES = todo, doing, blocked, done, dropped`
- Event ops: `add | update | note | log | drop | attach`. `attach` records
  `{art, kind, title, format, file, bytes}`; body is written under `artifacts/`.
- Status-not-deletion: `done`/`dropped` stay in the log (collapsed in the UI) so
  the board is an audit trail.

## Session write helpers

```
node append.mjs <sess> add    '{"title":"…","priority":2}'
node append.mjs <sess> update '{"id":"t_xxx","status":"doing"}'
node append.mjs <sess> note   '{"id":"t_xxx","text":"…"}'
node append.mjs <sess> drop   '{"id":"t_xxx"}'
some-output | node attach.mjs <sess> t_xxx reasoning "trace" --stdin
node attach.mjs <sess> t_xxx output "result" --file run.html
```

## The surface

```
node server.mjs                      # binds 127.0.0.1:8787 (TODO_BOARD_PORT overrides)
ssh -L 8787:localhost:8787 <box>     # from your laptop -> http://localhost:8787
```
Persisted as a systemd --user service via `./install.sh --systemd`:
`systemctl --user {status|restart|stop} omp-board`, `journalctl --user -u omp-board -f`.

Security: binds loopback only; reachability is the SSH tunnel. HTML artifacts
render in a scripts-OFF sandboxed iframe (+ CSP, nosniff); artifact routes are
id-validated (no path traversal).

## Orchestration — the session-binding hook

`hooks/pre/board.js` (loaded through the `~/.omp/agent/hooks/pre/board.js` shim) loads into every omp session and:

- **binds** a session to a task when launched by the board, claimed explicitly,
  or auto-registered; a resumed session can reuse its existing card;
- **injects** the live board into the model's context each turn
  (`before_agent_start`) — the agent sees its task, your notes, other open work;
- **exposes** `/board status|note|task|claim|attach|done|block|list` so the agent
  (or you) report progress and attach reasoning traces / outputs;
- **auto-captures** notable tool outputs as artifacts when `TODO_BOARD_AUTOCAP=1`
  (min size `TODO_BOARD_AUTOCAP_MIN`, default 400 chars);
- **never closes out** tasks on shutdown: the backlog changes only deliberately
  (`/board done|block`, or from the browser); idle session cards auto-archive.

Env: `TODO_BOARD_AUTOSESSION=1` gives each new session its own card;
`TODO_BOARD_AUTOCAP=1` enables output capture; `TODO_BOARD_CODE` points at the
code dir if relocated; `TODO_BOARD_DIR` relocates the data dir.

Every handler is wrapped so a board failure can never break a session.

## Review delivery

Live sessions receive comments via the terminal hook. Otherwise the server
launches `omp -p`, captures its output as an artifact and follows the resulting
transcript. Reviews for a busy worker queue in memory until the run closes.
Restarting the server loses pending reviews.

`session-parse.mjs` supplies the turns for both the interactive page and static
HTML export. The interactive page groups turns into a conversation and folds
tool traffic into expandable panels. Comments refer to original turn indices.
