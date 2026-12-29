# trine

[![CI](https://github.com/smokecat/trine/actions/workflows/ci.yml/badge.svg)](https://github.com/smokecat/trine/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

Trine is a self-hosted client for coding agents with end-to-end encrypted sessions.
Continue Claude Code, Codex or Gemini sessions from your phone or desktop,
inspect tool activity and respond to permission requests. Your engines run on
your own machines, and each relay serves a single owner.

[简体中文](README.zh-CN.md) · [Product scope](docs/PRODUCT.md) · [Deployment](apps/server/deploy/README.md) ·
[Security](SECURITY.md) · [Contributing](CONTRIBUTING.md)

## What it does

- Streams assistant messages, tool activity and subagent history. Subagent cards name the agent
  type and say whether it runs in the foreground or background ("Agent · Explore · 后台"); a
  background subagent shows "后台运行中" with its own timer until it finishes, and after a reload the
  card shows the final result, or "状态未知" / "已结束 · 结果未知" when the history can't tell.
  Expanding a card shows the prompt. Requires agent 0.26.0 or later.
  When subagent history reaches its size limit, Trine prioritizes failures and active calls.
  Cards warn about missing failures, active calls and unresolved background launches, including in nested tools.
  The client uses transcript order and message IDs to resume history after a reload. It rechecks
  older caches on upgrade. With older agents that omit user IDs, a prompt can appear twice.
- Folds consecutive thinking indicators and completed tool calls into one row. Expand it to see
  their order. Active work, failures and approvals stay visible. With a compatible agent,
  opening a group fetches any missing tool summaries in batches. Opening an individual card
  loads its detailed arguments and output preview. Older agents still include summaries in history.
- Shows message times like a chat app: day separators, a time marker after gaps of 10+ minutes,
  the time under each of your messages, and start times for replies and tools on hover or expand.
- Jump to an earlier message from the conversation outline. Hover over or click the small lines
  on the left of the chat, or tap the outline icon in the header on narrow or touch screens.
  The outline highlights the current turn and lists sent messages from all loaded history.
  Choose **加载更早的消息** at the top of the list to fetch another page.
- Rewinds a session to before one of your messages, restoring code, the conversation or both.
- Shows usage: each session's context window use, and per machine the 5-hour and weekly plan limits
  with their reset times (subscription accounts only). Limits refresh while sessions run, or on demand.
- Shows the output of local slash commands such as `/usage` and `/cost` as a card that keeps the
  terminal layout; `/usage` gets progress bars for each limit.
- The "/" menu matches command names loosely: prefixes first, then word starts, substrings and
  initials, so `/dep` finds `/local-deploy`.
- On phones, the compact header keeps the session title, status and permission mode in view.
  Tap the title to see the machine, working directory, model and usage in a bottom sheet.
  Choose **会话设置** there to change settings. On desktop, click the details below the title.
  The session menu also offers **会话设置…** on both layouts.
- Attaches images and files to messages: pick them, paste them or drop them onto the page.
  Attachments are encrypted in the browser and relayed as ciphertext; small images go to
  Claude inline, other files are saved on the agent's machine and handed over by path.
- Views files on the agent machine without SSH: preview buttons on Read/Write/Edit tool cards,
  clickable paths (including local `file://` links) in messages, and "浏览文件" in the session menu
  to browse the session's working directory. Markdown is rendered (relative links open the linked
  file), text and code are highlighted, PDFs open in the browser's viewer, images are shown,
  anything else can be downloaded. Read-only; limited to the session directory (plus its verified
  linked git worktrees when the repo root is in scope, with automatic fallback when a file exists
  only in a worktree or after a nested worktree has been removed) and the machine's trusted
  directories, and key material such as `.env` and private keys is always refused. The browser
  can go up past the session directory: a directory outside the scope shows what trusting it
  means and offers to trust it, and a "位置" menu jumps to the session directory, a bookmark or any
  trusted directory. The bookmark button in a directory's or file's header adds it to the
  bookmarks (per machine, shared by that machine's sessions; it does not widen what can be
  browsed). With agent 0.30.0 or later bookmarks are kept on the agent and appear on every paired
  device; bookmarks saved on a device before the upgrade are moved there the next time the file
  panel opens. Older agents keep them on this device only. Requires agent 0.20.0 or later
  (trusted directories: 0.24.0).
  Markdown previews get a table of contents (a side rail when there is room, a floating button
  otherwise) that follows your reading position, `#heading` links jump within the document or to
  another file, and front matter shows as a small metadata block. ```` ```mermaid ```` blocks render
  as diagrams with fullscreen and zoom, both in previews and in finished chat replies (still
  streaming: shown as code). Diagrams that reference external images or `url()` styles show their
  source instead, so a diagram never makes the browser contact another site. The reading position is kept
  when switching between source and rendered view or resizing the window. On desktop, files can
  also open in a workspace next to the chat: "在工作区打开" in the file drawer, "在侧边打开" on tool
  cards, or Alt-click a path. The workspace works like an editor area — tabs in groups, drag a tab
  to an edge to split, drag the dividers to resize; a single click opens a preview tab that the next
  file replaces until you keep it. It can be collapsed (tabs are kept behind "文件（N）") or
  maximized, and its layout is remembered per machine and working directory. Narrow windows fold it
  away automatically; phones keep the drawer.
- Shares reusable prompts through a paired agent. Settings defaults to the first compatible agent.
  Existing device-only snippets stay local until you move them to a shared library in Settings.
  The prompt button (under `+` on phones) combines all paired libraries and local snippets.
  Cached snippets work offline. Shared edits require a connection and reject stale versions.
  Older agents support local snippets only.
- Optional local voice dictation in the session composer: tap the microphone to record (up to 60 s)
  and tap confirm to transcribe on the selected agent machine using a local SenseVoice model. Audio
  travels inside a single online-only encrypted `live` frame without being saved on the relay or
  agent, and the transcript is inserted at the cursor for review before sending (failed clips stay
  in tab memory for one-tap retry). Off by default; enable on the agent by setting both
  `TRINE_SPEECH_PYTHON` (a Python environment with `av`, `numpy`, `opencc`, `faster-whisper` and
  `sherpa-onnx`) and `TRINE_SPEECH_MODEL` (directory with `model.int8.onnx` and `tokens.txt`).
  Includes a shared per-machine dictionary and local deterministic replacement rules (plus
  one-tap learning when you fix a dictated term before sending), and an optional text-polish
  toggle in Settings (off by default, backed by non-persistent Claude Haiku on the transcribed
  text only, with one-tap revert to the original local transcript).
- Lists, resumes, renames and archives sessions across paired machines; right-click,
  multi-select (Ctrl/Cmd/Shift-click) or the directory menu to archive in bulk, and copy a
  session's working directory.
- Starts a new session in a directory that does not exist yet: the new-session sheet marks the
  path as new, and "开始会话" first asks you to confirm the directories the agent will create
  (`mkdir -p`, at most 16 levels). It never creates them under key-material directories such as
  `.ssh` or `.git`, inside the agent's own home, or under `/proc`, `/sys` and `/dev`; it does not
  use `sudo`. Requires agent 0.27.0 or later; older agents start the session as before.
- Shows CPU, memory, disk, network and claude process usage for each agent machine (list header,
  machine cards, machine details). It refreshes only while the page is visible, at an interval set
  in Settings (1 minute by default, 5 seconds on the machine page), and can be refreshed by hand.
- Pins sessions and workspaces (most recently pinned first). When grouped by workspace, groups
  keep a fixed order (newest workspace first) instead of jumping around as sessions change state.
  A pinned workspace stays in the list even when it has no sessions, and every workspace header
  has a `+` that opens the new-session dialog with that machine and directory selected. Pinned
  workspaces can be reordered from the group menu (上移 / 下移 / 移到本机最前) or, on desktop, by
  dragging; the order is kept by the agent, so all devices paired with that machine see the same
  order (requires agent 0.26.0 or later).
- Extensions: programs on the agent machine can add a panel, a badge and action buttons to the
  session page and the composer (for example a project's task list, with "resume this task in a new
  session"), and sessions can be linked to their items; list rows show the links, and a workspace
  group's menu opens the same panel without entering a session. A new session can start from an
  extension item (prefilled first message, linked automatically), and link changes and extension
  actions leave a note in the session timeline. The browser never runs extension code; it only renders the
  data the agent returns, and actions run on the agent after a click. Install with
  `trine-agent ext add <dir>`; see [extensions](docs/EXTENSIONS.md). Requires agent 0.16.0 or later
  (0.17.0 for starting from an item and timeline notes). From agent 0.31.0, when an extension
  action asks to start a new session (such as resuming a task), the confirmation dialog lets you
  switch the engine, model, reasoning effort and permission mode and edit the first message
  before it runs. From agent 0.26.0 an extension's buttons
  in the session panel can open a file or directory in the file viewer (for example a task's
  folder); the usual file scope and trust rules apply, and an extension can never trust a
  directory for you.
- Shows the Claude Code version each machine's sessions use and updates it remotely (`claude update`).
  The agent checks the release channel Claude Code updates from (`autoUpdatesChannel`, `latest` by
  default) shortly after start and every 6 hours, and machine cards flag a newer version; "检查更新"
  on the machine page checks right away. Automatic checks are off when `DISABLE_AUTOUPDATER` or
  `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` is set. Checking requires agent 0.19.0 or later.
  From agent 0.31.0 each engine card has an "自动更新" switch (off by default, stored on the
  agent and shared by every paired device): when a check finds a newer Claude Code or Codex, the
  agent updates it the same way as the update button. Running sessions are not restarted, and
  the card shows the last automatic update's result. Claude Code is offered only when the agent
  uses a global `claude` (the SDK's bundled copy cannot be updated).
- Restarts the agent safely after you update its checkout, from the machine page or with
  `trine-agent restart` (also from inside a trine session): it checks the new code first, waits
  until no session is busy, then exits for the service manager to start it again. Restarting
  the agent any other way ends every running session, including the one that ran the command.
  Requires agent 0.18.0 or later run by systemd or another service manager; see
  [restarting the agent](apps/server/deploy/README.md#run-the-agent-as-a-service-and-restart-it-safely).
- Runs Codex next to Claude Code when the machine has a signed-in `codex` CLI: start and continue
  sessions (including ones from the CLI or VS Code), streaming, approvals, stop, queued messages,
  model and permission mode, images and files, rename and delete. New sessions pick an engine and
  the list can filter by it. New Codex sessions default to full access; change it in Settings. Plan
  mode, Claude background tools, cost and restoring files on rewind are Claude-only for now. Set `TRINE_ENGINES=claude` to turn
  Codex off, `TRINE_CODEX_BIN` to choose the executable. Requires agent 0.21.0 or later.
- [Long-running Codex tasks](docs/LONG_TASKS.md) run on the agent after you close the browser.
  Choose a model, permissions, time and token budgets, and independent checks. When a check fails,
  the agent sends a bounded diagnostic back to the same goal for repair. You can inspect evidence
  and pause or resume from any paired device. Requires agent 0.33.0 and native Codex goal support.
  Persistent effort and automatic review can increase usage. The local scripting interface is opt-in.
- With agent 0.23.0 or later, updates and version checks follow how the engine was installed: Homebrew
  (cask or formula) and apt use the package manager, and the machine page shows the exact command. The
  latest version is what that package manager can install. apt needs passwordless `sudo` for the agent's
  user; otherwise the error tells you the command to run on the machine.
- With agent 0.22.0 or later, Codex sessions can also rewind the conversation (files are not
  restored, and the dialog says so), compact with `/compact`, run skills from the `/` menu and choose a
  reasoning effort. Sub-agent activity shows as tool cards (from agent 0.26.0 with the sub-agent's
  nickname, role and status, and approvals a sub-agent asks for appear in the parent session marked
  "来自子 agent"). The machine page has a card per engine, with
  Codex's version and an update button (`codex update`). The agent checks GitHub for the latest Codex
  release shortly after start and every 6 hours.
- With agent 0.28.0 or later, the Codex card also has "重启 Codex 进程": it replaces the agent's
  `codex app-server` and, if the machine's own Codex daemon (`codex app-server daemon`, used by the
  Codex terminal UI) is running, restarts that too. Codex does not reload a login for a different
  account in a running process, so use this after switching accounts with `codex login`. It refuses
  while a Codex session is replying or has queued messages; idle sessions resume on the next message.
- With agent 0.32.0 or later, runs Gemini through the Antigravity CLI (`agy acp`) when the machine
  has a signed-in `agy`: start and continue sessions (including ones from the `agy` terminal UI),
  streaming, approvals, interactive questions (`ask_question` via ACP form elicitation, including in
  完全访问), stop, queued messages, images and files. The new-session sheet and session
  settings offer agy's models (Gemini, and the other models agy offers) with their thinking levels;
  new sessions use the configured default permission mode (initially 完全访问, changeable in Settings),
  and individual sessions can switch between 计划 / 询问 / 自动改文件 / 自动 / 完全访问 in session settings.
  完全访问 has no ACP mode, so those sessions run in a separate agy
  process started with `--dangerously-skip-permissions`; switching into or out of it takes effect
  from the next message. The list, titles and history come from agy itself (`session/list`, history by
  replaying the session in a separate read-only agy process), and the session header shows context
  usage. Message times in older history are the session's last update time (agy does not record them).
  Account 5-hour and weekly quota limits are read via agy's `statusLine` setting without sending a prompt,
  and the machine page checks agy's release manifest every 6 hours and can run `agy update` (including
  the per-engine automatic update switch). agy processes started by the agent run with
  `AGY_CLI_DISABLE_AUTO_UPDATE=true`, so agy is updated only through the agent. If agy is replaced anyway
  (for example by running `agy` in a terminal), the agent starts a fresh agy process before the next
  session start, or retries a turn that failed because the old process could no longer start sessions. Rename, delete and rewind are not available for Gemini. If agy is not signed
  in, its engine card says so; sign in by running `agy` on the machine, then use "重启 Gemini 进程".
  `TRINE_ENGINES` lists the engines to enable (default `claude,codex,gemini`), `TRINE_GEMINI_BIN`
  chooses the `agy` executable.
- Opens a [side chat](#side-chat) from **⋯ → 侧边聊天** while the main session keeps running.
  You can ask follow-up questions and optionally include recent conversation text.
- Hides temporary sessions by default (working directory under a system temp directory, or
  non-interactive runs such as `claude -p`); a list filter shows them again.
- Relays tool approval requests and interactive questions to your browser.
- Pairs devices with a QR code or text payload and a manually verified short authentication code.
- Encrypts session payloads between the browser and agent; the relay stores ciphertext and routing metadata.
- Optionally sends generic activity notifications through Bark.

**Status:** an early, single-owner self-hosted project. The UI is currently in
Chinese. macOS agent development and a Linux relay are the primary targets;
Windows is not validated. This is not a multi-tenant service or an official
Anthropic product. There is no hosted service or prebuilt installer.

## Side chat

Update the web app, relay and agent together. The session menu offers side chat for
Claude Code and for Codex CLI 0.179.0 or later with isolated ephemeral threads.
Gemini stays unavailable because agy saves its conversations. A wide window shows
the two chats side by side. Narrow windows use a drawer.

By default, opening the panel captures recent text already loaded in that tab.
Turn off **引用主会话** before the first question to start without it. The snapshot
includes delivered user text and finished replies. It excludes attachments, queued
messages, command output and tools. Later activity in the main session stays separate.
Each question sends the snapshot and recent side-chat turns to the same engine,
using the session model when known or the engine default. Each history is limited
to the latest 40 messages and 24,000 UTF-16 code units. Calls use model quota
separately from the main session and have no tools.

Closing the panel, switching sessions or reloading clears the side chat and its
draft. Trine requests cancellation of any active answer. Side chats require a live
connection and cannot be recovered through the temporary-session list filter.
See [data handling and cancellation](SECURITY.md#side-chat).

## Requirements

- [Bun](https://bun.sh/) **1.3.11** (the pinned test baseline).
- A working [Claude Code](https://code.claude.com/docs/en/overview) installation
  and your own authorized authentication. Model access and billing are supplied
  by Anthropic or your configured provider, not by trine.
- A current browser. Remote access requires HTTPS/WSS; local development uses loopback HTTP.

The agent uses Claude Agent SDK 0.3.251 and prefers `claude` on your PATH. The SDK
has separate terms and may install its own CLI fallback. Set `--claude-bin` to
select an executable. See [third-party notices](THIRD_PARTY_NOTICES.md).

## Run locally

```bash
git clone https://github.com/smokecat/trine.git
cd trine
bun install --frozen-lockfile
mkdir -p .dev
```

Run these commands in **three terminals**, each from the repository root:

```bash
# 1. Relay: listen on loopback and keep test state separate from your real agent.
TRINE_DB=.dev/relay.sqlite bun run dev:server
```

```bash
# 2. Web UI and same-origin API proxy.
bun run dev:web
```

```bash
# 3. Issue a short-lived invitation, then paste it at the agent's hidden prompt.
# Only the invite command prints the secret; keep this terminal private.
bun run agent:invite create --db .dev/relay.sqlite
# Choose a model your Claude account can access.
TRINE_DEFAULT_MODEL=sonnet bun run dev:agent --   --server http://localhost:5173 --home .dev/agent --enroll --pair
```

Open <http://localhost:5173>, paste the pairing payload, compare the codes on both
devices, and approve in the agent terminal **only if they match**. Keep that
terminal interactive. Use exactly the same hostname for the browser and agent;
`localhost` and `127.0.0.1` are different browser origins.

The development agent can still operate your real Claude workspaces. The separate
`.dev/agent` directory isolates trine identity/state, not Claude Code permissions
or history. Start with a disposable project and review permission requests.

For a phone or an Internet-facing relay, follow the [deployment guide](apps/server/deploy/README.md).
First and additional agents use the same one-time invitation flow; no registration
window or relay restart is needed. Keep the same `--home` and omit `--enroll` on
subsequent starts. Browser pairing still requires manual confirmation; to add a
browser to an agent that is already running (for example as a service), run
`bun run dev:agent -- pair --home <dir>` instead of starting a second agent.
See [enrollment and recovery](apps/server/deploy/README.md#4-enroll-the-first-agent-and-pair-a-browser).

## Architecture

```text
Browser ── HTTPS / WebSocket ── Relay ── outbound WebSocket ── Agent ── Claude Code
   └──────────── encrypted application payloads ───────────────┘
```

| Package | Responsibility |
| --- | --- |
| `packages/core` | Types, Zod protocol schemas, crypto and authentication client |
| `apps/agent` | Claude SDK bridge, local session management, pairing and outbound connection |
| `apps/server` | Hono/Bun relay, device authentication, SQLite retention and optional Bark push |
| `apps/web` | React/Vite browser interface, device keys and encrypted communication |

See [architecture](docs/STRUCTURE.md), [design decisions](docs/DECISIONS.md) and
[protocol requirements](docs/PROTOCOL-REQUIREMENTS.md). Notes on removed features are in
[docs/archive](docs/archive/SUPER_AGENT.md). Design notes and source
comments are primarily in Chinese.

## Configuration and data

The agent requires `--server` or `TRINE_SERVER`. Its default state directory is
`~/.trine`; `--home`/`TRINE_HOME` overrides it. `TRINE_DEFAULT_MODEL` selects the
fallback model (default `opus[1m]`). `TRINE_SUPERVISED=1` tells the agent that a service manager other than systemd restarts it,
which enables restarts from trine. `TRINE_MAX_SESSIONS` (default 10) and `TRINE_IDLE_TIMEOUT_MS` (default 15 minutes) control
active sessions, i.e. sessions with a running Claude Code child process. When the limit is reached,
the agent first shuts down the child process of the least recently active idle session (its
transcript stays and it resumes on the next message); archiving a session also releases its idle child
process. The web list marks such sessions as 驻留 and shows `子进程 n/max` for the machine.

**Super Agent (removed).** The optional Super Agent workspace and native
controller were removed. An agent that still has `TRINE_SUPER_*` variables set
logs one warning and ignores them. Its old data stays on disk until you delete
it; see the [archive](docs/archive/SUPER_AGENT.md#8-upgrading-and-manual-cleanup).


**Agent startup and recovery.** A new identity creates a private `state.json`
before connecting. Existing installations keep their valid v1 files, including
session permissions, model settings, rewind points and replay cursors. With an
existing identity, a missing, unreadable, invalid, unsupported or mismatched
file stops startup before the relay can deliver queued inputs. This also applies
if the initial setup stopped after creating the identity but before saving state.

On first load of a valid legacy v1 file, the agent adds a generation ID and
SHA-256 digest and writes a private (0600) `state.json.preferences` alongside it.
This local plaintext copy lists session IDs, engines, models and optional effort.
Sessions with pending rewinds are omitted. Configuration changes replace the
main file first, then the copy. Cursor updates skip an up-to-date copy.
A failed backup is retried on the next write, flush or start. An older agent can
drop the generation on write. The next upgrade rebuilds from the valid main file.

With the agent stopped, run `trine-agent review-preferences --home <dir>` in a
private terminal. If the v1 header still identifies the matching machine,
generation and digest, this prints preferences for manual review, excluding
known deletions. Check the native session, branch, deletion status and current
model and effort support before reselecting settings. The command never starts
engines, contacts the relay or applies settings. It cannot recover permissions,
directories, rewind points, replay cursors or execution outcomes. The files
are replaced separately without fsync. A crash can lose recent changes and a
matching pair can still be stale. Keep both files private.

**Repair after a clean stop.** On a normal, idle shutdown the agent can leave a
one-use local checkpoint in `state.json.repair` and `state.json.repair.seal` (0600).
Keep them private. The plaintext checkpoint includes working directories, session
settings, costs, rewind points and per-stream sequence numbers. A successful
state load retires it before connection. Busy exits, self-restarts and crashes do not
produce this checkpoint.

If the current file was damaged **in place** after that stop, disable automatic
restart. Check the original machine, installation, relay history, outstanding
inputs and effects independently. Only if these are known and settled, run
`trine-agent repair-state --home <dir>` in a private terminal and type `REPAIR`.
The command preserves the damaged bytes, replaces the main file atomically
and leaves the agent stopped. Review the result before starting it. Claude
and Gemini return to default or plan mode, Codex to read-only. No approvals
or prompts are restored. Missing or replaced files, changed identity, recipients,
session flags or checkpoint, and pending restart markers prevent repair.
The command is disabled under `TRINE_RECOVERY_HOLD`. Never use it for a clone,
downgrade or backup restore. See [limits](SECURITY.md#lost-devices-and-recovery).

When resuming a Claude session without local parameters or a pending rewind,
the agent can read up to 4 MiB of local transcript from the matching project.
Only the latest main-branch plan setting and supported effort are considered.
Saved choices take precedence. Missing, oversized or inconsistent history
falls back to ordinary resume. Effort may affect model usage and cost.

For restored data or uncertain history, follow [recovery isolation](apps/server/deploy/README.md#recovery-isolation)
before startup. Set `TRINE_RECOVERY_HOLD=1` for both services. Restarts with
`--continue` now require a one-use temporary file. Legacy continuations are skipped.

Keep the agent stopped and preserve the original files. Check the selected
`--home`, file permissions, free space and agent version. Retry after fixing
access to the current matching state. Do not delete the file, restore an old
snapshot or downgrade to bypass the check. Old cursors can replay commands.
There is no automatic backup recovery or way to detect every stale v1 file.
If the current state cannot be verified, review outstanding inputs before
choosing a [reset](SECURITY.md#lost-devices-and-recovery).
For experimental v7 ledgers, see [offline review](docs/RECOVERY-REVIEW.md).

Attachments: the default limit is 10 files and 64 MB per message, adjustable in
Settings → Attachments up to the relay's per-file cap (`TRINE_BLOB_MAX_BYTES`, default
256 MB). Images are sent as-is unless you set a compression threshold there. The relay
keeps encrypted attachments for `TRINE_BLOB_TTL_MS` (default 7 days) in
`TRINE_BLOB_DIR` (default `blobs/` next to the database); afterwards, opening one asks
the agent to upload it again from its copy under `<home>/uploads`. Images up to about
3.75 MB and 2000 px are given to Claude inline; larger images and other files are listed
by path for Claude to read. Requires agent 0.11.0 or later.

File viewing: any paired device can list and read files in a session's working directory and in
the machine's trusted directories. Trusted directories come from two places: `TRINE_FILES_ALLOW`
on the agent (`:`-separated, absolute or starting with `~`; read-only in the browser), and the
list kept in `<home>/files.json`, which any paired device can change from the file panel or the
machine page (agent 0.24.0 or later). Trusting applies to every session and every paired device of
that machine. `/` cannot be trusted, and the browser warns before trusting the home directory or
one of its parents. `TRINE_FILES=off` turns the feature off. Symlinks are followed only if the target is
in scope, and key material is always refused: `.env` files (templates such as `.env.example`
are allowed), private keys and certificates, `.netrc`/`.npmrc`/`.pypirc`, anything under
`.ssh`, `.gnupg`, `.aws`, `.git`, `.docker` or `.kube`, the agent's own home, and `/proc`, `/sys`
and `/dev` (agent 0.24.0 or later). Files up to
20 MiB are encrypted by the agent and passed through the relay like attachments (same
`TRINE_BLOB_TTL_MS`). Requires agent 0.20.0 or later.

Model fields accept Claude Code family aliases (`fable`, `opus`, `sonnet`, `haiku`, and
suffixed forms such as `opus[1m]`), which Claude Code resolves to the latest model in
that family, as well as full model IDs. The web app's preset model list contains only
aliases. New sessions preselect the model from Settings → New session defaults
(initially `opus[1m]`) and directly apply the configured default permission mode
(initially `bypassPermissions`, hidden on the new-session sheet); each session keeps its
own model and permission mode afterwards and can be adjusted in session settings. Change
the default permission mode in Settings if you do not want new sessions to skip tool approval.

Claude sessions also support choosing an effort (`low`, `medium`, `high`, `xhigh`,
`max`) when creating a session or in session settings; changes apply to the next turn.
Claude Code handles the selected model's supported range. Settings → New session defaults
saves a separate effort preference for Claude and Codex on this browser. “Follow configuration”
leaves the engine's own setting in charge. Models that do not support the saved Codex effort
fall back to their defaults, and older agents without the effort capability receive no override.
These defaults only preselect new sessions; existing sessions keep their own settings.
The Settings page groups session defaults, appearance and input, attachments and extensions,
devices and connections, and maintenance, with navigation for desktop and mobile.

In the message box, the Return key on touch devices (phones, tablets) always inserts a
new line; tap the send button to send. With a physical keyboard, Settings → Send key
chooses between Enter to send (Shift+Enter for a new line, the default) and Cmd/Ctrl+Enter
to send (Enter for a new line). Cmd/Ctrl+Enter sends in both modes.

On startup, the browser preloads the three most recently active cached timelines
from IndexedDB. On reconnect, it requests updates for paired machines first, then
open sessions and up to three other recently active cached sessions. Other sessions
can wait until you open them or new activity arrives. Interrupted paged replay
resumes from the last committed page when the same tab reconnects.

When you open a session without a saved history page, the browser asks a compatible
online agent for up to 60 recent entries while the relay replays older events.
With cached history, a replay spanning multiple pages can trigger one extra request
for recent entries. You can read the preview while replay commits events in order.
The preview itself never advances or saves the replay cursor. Choose **加载更早**
to reveal up to 100 more local entries at a time, then fetch older pages from the agent.

Update both the web app and agent to get all these improvements. Some engines still
read the entire transcript. You can send messages, stop a run or respond to approval
requests during the read. These changes require no relay protocol upgrade or extra
model calls.

While the page is visible, the browser checks the relay when returning to the foreground,
after a request times out and after a minute without a sync. It uses an incremental sync
for one paired machine over the existing connection. The agent can be offline. No model
calls or protocol upgrade are required. If the first outstanding sync stalls for 25 seconds
or takes five minutes without a completion marker, the browser reconnects and resumes
from the original cursor. After three consecutive sync failures, click **立即重连** to retry.
Reconnecting does not resend session creation, messages or approvals already sent.
A timed-out operation may have succeeded. Check the session before trying again.

Messages sent while Claude is working wait in a queue above the message box and run in order
when the current task ends. Each queued message can be recalled, or recalled and put back into
the message box for editing; with an empty message box, the Up arrow edits the last one. A queued
message enters the conversation only when it starts running. Stopping the task keeps the queued
messages it dropped in the queue area, where you can resend, edit or discard them. Messages held
by the relay while the machine is offline can only be recalled. Recall and these receipts need
agent 0.15.0 or later; with older agents, queued messages appear in the conversation straight
away and cannot be recalled. Update the web app before restarting agents on 0.15.0: older web
apps ignore the new receipts, so messages dropped by a stop would stay marked as queued.

The relay keeps successful recall and expiry records for at least as long as the
matching encrypted frames. It removes a queue-full rejection from replay before
notifying the sender. Schema v6 adds a database guard for these records.
Older relays refuse the upgraded database. See [backup and rollback](apps/server/deploy/README.md#7-backups)
before upgrading. Older relays may have already discarded the records needed to distinguish these inputs
from ordinary undelivered messages. Upgrading cannot identify those cases. Check
the session before resending an uncertain input.

To rewind, hover over (or tap) one of your messages and choose **Rewind to here** (agent 0.9.0
or later, session idle). The dialog previews the change and offers the same three options as
Claude Code's `/rewind`: restore code and conversation, conversation only, or code only.
Rewinding the conversation removes that message and everything after it on every device and
puts the message back into the input box. Code is restored from Claude Code's file checkpoints,
which the agent now enables for every session (Claude Code stores them in its own configuration
directory). Only edits made through Claude's editing tools can be restored; changes made by
Bash commands or by hand cannot. Turns that ran before checkpoints were enabled can only rewind
the conversation, and the first message of a session can only restore code.

The relay reads environment variables. Copy the
[environment template](apps/server/deploy/trine-server.env.example) outside the
checkout and edit that copy. Keep the listener on loopback behind your TLS proxy.
`TRINE_OPEN_REGISTRATION` is deprecated and cannot enable registration.

| Location | Contents |
| --- | --- |
| Agent `~/.trine/` (or `--home`) | Private identity keys, paired recipients, session flags and counters |
| Claude Code's local configuration directory | Claude's own transcripts, settings and credentials |
| Browser localStorage / IndexedDB | Private keys, pairing data and cached plaintext history |
| Relay SQLite database | Device public keys, token hashes, ciphertext and routing metadata |

End-to-end encryption does not encrypt browser storage or protect against a
compromised browser, agent, or server that replaces the frontend JavaScript.
Read the [threat model and recovery guidance](SECURITY.md).

## Development

```bash
bun run typecheck
bun test
bun run build
# Or run all three:
bun run check
```

Tests use temporary state and fake/injected model calls; an Anthropic credential
is not needed. Production web output is `apps/web/dist/`. CI checks the locked
dependency installation, types, tests, build and secret patterns. See
[CONTRIBUTING.md](CONTRIBUTING.md) for test data and disclosure rules.

## License

trine's original code is [MIT licensed](LICENSE). Dependencies and copied/adapted
third-party portions retain their own licenses; see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
Claude Code and Claude Agent SDK are separate products governed by their own terms.
