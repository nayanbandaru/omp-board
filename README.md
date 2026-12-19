# omp-board

A localhost browser board for your [omp](https://github.com/can1357/oh-my-pi) agent
sessions. Every omp session can show up as a card; open one to read the
transcript rendered like a chat (markdown, LaTeX math, highlighted code, images,
file previews), leave review comments on any turn or highlighted passage, and
send them back into the session.

- **Zero runtime dependencies.** Plain Node `>=18`, no `npm install`. KaTeX,
  highlight.js and Mermaid are vendored in `public/vendor/` (see `VERSIONS`); no CDN is needed.
- **Event-sourced.** State is an append-only log in `events/`, one file per
  writer, folded on read. Concurrent sessions never clobber each other.
- **Localhost only.** The server binds `127.0.0.1`; reach it from a laptop over
  an SSH tunnel.

## Install

```sh
git clone https://github.com/nayanbandaru/omp-board.git ~/omp-board && cd ~/omp-board
./install.sh              # hook every omp session into the board
./install.sh --systemd    # ...and run the board as a systemd --user service
node server.mjs           # or run it in the foreground instead
```

Open <http://127.0.0.1:8787>. On a remote box: `ssh -L 8787:localhost:8787 <box>`.

`install.sh` writes a shim at `~/.omp/agent/hooks/pre/board.js` that
re-exports `hooks/pre/board.js` from the checkout, so `git pull` updates the
hook with no copy step. An existing `board.js` there is moved to
`~/.omp/agent/board.js.bak.*`. `./install.sh --uninstall` removes the generated
shim and service. Older systemd units without the installer marker are left
alone; review and move those aside before reinstalling with `--systemd`.

To give **every new omp session its own card** automatically:

```sh
./install.sh --auto
```

This works across shells. Set `TODO_BOARD_AUTOSESSION=0` to opt out for one
session. A plain `./install.sh` restores manual registration (`/board add` or
`/board claim`) unless you set `TODO_BOARD_AUTOSESSION=1`.
omp reads hooks at start-up, so already-running sessions need a restart.

## What you get

**Board** (`/`)
- **Current sessions** as cards, plus a roadmap backlog and a list where you
  can restore completed, dropped or archived tasks.
- **Split view:** open a card, then choose another session from **+ Split view**.
  Keep up to four open. Drag the middle divider or use its arrow keys to
  resize; double-click to reset. Narrow screens stack sessions vertically.
- **Expand** a pane to read it alone, then **Show all** to return. Each pane
  keeps its own scroll position and unsent comments. Use **New tab** or
  Cmd/Ctrl-click a card’s **Open** link for separate browser tabs.
- **Drag to reorder** by the ⠿ grip; the order persists.
- **Auto-archive:** cards idle for `TODO_BOARD_ARCHIVE_DAYS` (default 3) move to
  archived, and come back by themselves if the transcript is written again.
- **Waiting-on-you alerts:** a card is flagged when its session shows a tool
  approval prompt, asks a question (`ask` tool), or finishes its turn. You get an
  in-page toast plus an optional desktop notification (header toggles);
  clicking either opens the card.
- Automatic cards show the project and first prompt until omp names the
  session. Click a title to rename it; manual names stick.
- Search active cards by title, project, prompt or ID. Use **Copy resume**
  for the terminal command, or **Details** for the transcript path and task controls.

**Task page** (`/task/<id>`)
- Transcript as a conversation: your prompts, the agent's replies, tool calls
  folded into a collapsible reasoning panel.
- Markdown with **KaTeX math** (`$…$`, `$$…$$`, `\(…\)`, `\[…\]`,
  `\begin{aligned}…`), highlighted code blocks with copy buttons, agent-drawn
  ```` ```svg ```` figures, pasted images, and **file chips** for local paths
  the agent mentions (click to preview the image, markdown or code).
- Fenced `mermaid` diagrams render locally. Click a diagram to zoom or use
  **Diagram source** to inspect and copy the text. Invalid diagrams show their source.
- The board asks before closing an overlay with unsent comments.
- Comment on any turn or highlighted passage, then **send the batch** to the
  agent as one prompt.

## How review delivery works

- **In terminal:** board and terminal share the same conversation. Type in
  **Message this session** or submit comments. **Queue** (Cmd/Ctrl+Enter)
  waits for idle. **Send now** steers the agent at its next opportunity and
  can interrupt work in progress. It does not undo work already performed.
- **Pending** shows the origin and text of waiting prompts. Cancel a row
  before delivery; after the terminal or worker claims it, cancellation is
  no longer available. If the terminal goes away, its pending prompts stay
  in the inbox for that session, not a new background run.
- In a linked, busy terminal, ordinary text submissions (Enter or Ctrl+Enter)
  join the shared queue. Use `/board now <message>` to steer instead. Idle
  text with no backlog goes straight to omp. Other commands, attachments and
  native queue shortcuts stay under omp's control, outside the shared queue.
  Restart existing terminals with `/restart` to load the new hook. Older
  hooks and Remote support basic delivery, not live steering controls.
- **No linked terminal:** the board asks before resuming in the background,
  since omp may fork the transcript. Compact resume starts a separate
  conversation. The board follows the resulting session. With a board
  worker active, **Send now** asks before stopping that worker and starting
  your message next. Other pending worker prompts stay in memory; let them
  finish before restarting the board.

## In-session commands

The hook adds `/board` inside omp:

```
/board list | add <title> | claim <t_id> | task <new title> | note <text> | log <text>
/board attach <path> [kind] | figure <png> [caption]
/board status <todo|doing|blocked|done> | done | block
/board queue [message] | now <message> | cancel <pending id>
```

It also injects the open backlog into each turn's context (~600 tokens).

## Configuration

| env var | default | meaning |
| --- | --- | --- |
| `TODO_BOARD_PORT` | `8787` | server port |
| `TODO_BOARD_DIR` | the checkout | data dir (`events/`, `artifacts/`, `sessions/`, `live/`, `inbox/`) |
| `TODO_BOARD_CODE` | the checkout | where the hook finds `lib.mjs` (only if relocated) |
| `TODO_BOARD_AUTOSESSION` | off | `1` = each new omp session gets its own card |
| `TODO_BOARD_AUTOCAP` | off | `1` = auto-attach long tool outputs as artifacts |
| `TODO_BOARD_AUTOCAP_MIN` | `400` | min chars for auto-capture |
| `TODO_BOARD_ARCHIVE_DAYS` | `3` | idle days before auto-archive; `0` disables |
| `TODO_BOARD_IDLE_MIN` | `30` | kill a board-launched run after this many idle minutes |
| `TODO_BOARD_MAX_SPAWN` | `3` | max concurrent board-launched runs |
| `OMP_BIN` | `omp` on `PATH` | omp binary the server launches (`install.sh --systemd` pins it) |

## Security model

- Binds loopback only. Browser writes must come from the same origin, including
  the port. Local programs can still access the board without authentication;
  don't expose the port.
- HTML artifacts render in a scripts-off sandbox with external resources blocked.
- `/api/blob/<task>/<sha256>` serves only omp blobs that task's transcript
  references.
- `/api/file/<task>?path=` serves a local file only if its exact path appears in
  that task's transcript, it resolves under `$HOME` or `/tmp`, no path segment
  starts with a dot (so `~/.ssh`, `~/.aws` and similar are never served), its
  extension is an image or text type, and the request's `Host` header is
  loopback (defends against DNS rebinding).

## Layout

```
server.mjs          HTTP server: board, task pages, review/spawn routes, archive sweep
lib.mjs             paths, appendEvent, readAllEvents, fold
session-parse.mjs   omp .jsonl -> turns, tokens, images, cwd
session-render.mjs  export a transcript as standalone, script-free HTML
prompts.mjs         prompt builders for board-launched runs
inbox.mjs           shared terminal prompt queue, delivery and cancellation
attach.mjs          attach an artifact to a task
append.mjs          CLI write helper (add|update|note|drop)
show.mjs            terminal view (node show.mjs [--watch])
smoke.mjs           concurrency, event log, artifact and HTTP regression checks
hooks/pre/board.js  the omp hook
public/             board + task page client; vendor/ = KaTeX, highlight.js, Mermaid
install.sh          hook shim + optional systemd unit
```

Runtime data (`events/`, `artifacts/`, `sessions/`, `live/`, `inbox/`) is
gitignored and created on first use.

`DESIGN.md` has the UI token rules; `PLAN.md` the design notes.

## Test

```sh
node smoke.mjs
```

## Limitations

- The board cannot answer an approval prompt for you; it tells you which
  session is waiting, and you answer in its terminal.
- A session killed without a clean exit can leave a stale "waiting" flag on its
  card until its next turn.

## License

MIT; see `LICENSE`. Vendored KaTeX (MIT), Mermaid (MIT) and highlight.js (BSD-3-Clause) keep
their own licenses in `public/vendor/`.
