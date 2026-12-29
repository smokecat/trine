# Security policy and threat model

trine is an early, single-owner remote-control tool. A paired browser can operate
Claude Code with the permissions of the agent's OS account. Use a dedicated,
least-privileged account and inspect permission prompts. Do not expose a shared
public instance or treat devices from different people as isolated tenants.

## Reporting a vulnerability

Use [GitHub private vulnerability reporting](https://github.com/smokecat/trine/security/advisories/new).
If that channel is unavailable, open an issue asking for a private reporting
channel without publishing exploit details, keys or transcripts. Only the latest
`main` is maintained; there is no promised response time or backport policy.

## What encryption protects

Session payloads are encrypted between the browser and agent using libsodium
crypto_box (X25519 + XSalsa20-Poly1305). Ed25519 challenge-response authenticates
devices to the relay. Pairing requires manual verification of a short code.
The relay sees routing metadata, device public keys, timing and ciphertext.
Message attachments are encrypted in the browser with a random per-file key
(libsodium secretstream) that travels only inside the encrypted message; the relay
stores the ciphertext and can see each attachment's size and upload time.
Shared prompt snippets travel in encrypted machine snapshots and are cached by paired
browsers. Every device paired to that agent can read and replace them. The agent stores
them as plaintext in `prompts.json` (0600). Protect browser storage and agent backups.
Removing a snippet cannot erase earlier cached copies on disconnected devices.
Optional Bark notifications reveal the event type and a machine identifier or
configured alias, not the session title or message body.

Opting into Web Push gives the relay a browser subscription endpoint, subscription keys, per-device muted session identifiers and event-time visibility acknowledgements. Protect these records and VAPID private keys as secrets. The push provider receives an encrypted notification and delivery metadata. The browser may add a locally cached session title on the lock screen, including text from the first prompt. Disable system notifications on shared devices.

The relay must still enforce authentication, quotas and replay checks. Encryption
is not a substitute for those controls, backups or TLS.

## Side chat

The browser holds the side chat in memory. Trine uses the paired device keys for
online-only frames. The relay sees the machine, device, frame size, timing and
delivery mode. It forwards ciphertext without saving it for sync, offline delivery
or push. The agent checks a fresh one-use challenge before starting each model call.
No main-session permissions, tools, goals or approvals are inherited.

The agent requests a fresh nonpersistent Claude query or an isolated ephemeral
Codex thread for each question. Closing the panel sends a cancellation. A lost
connection can leave a call running until the agent misses 30 seconds of keepalives.
Cancellation cannot retract text already submitted or charges already incurred.
The engine, operating system and model provider can have their own diagnostic
logging and data retention policies. The original history remains in its usual
locations.

## Local voice dictation

Optional voice dictation records audio in the browser and transcribes it on the
selected agent machine using a local SenseVoice model. The feature is off by
default and only advertised after the agent's startup probe verifies the Python
environment and local model directory configured via `TRINE_SPEECH_PYTHON` and
`TRINE_SPEECH_MODEL`.

Audio travels inside a single online-only `live` ciphertext frame (capped at
280 KiB raw audio / 60 seconds). The relay sees only routing metadata, device
IDs, ciphertext size and timing, and forwards without persisting, offline-queueing
or replaying the frame (only transient in-memory backpressure queueing on the
active socket). The agent issues a fresh single-use challenge before
accepting audio (`speech.hello` never loads the model), runs at most one
transcription at a time, decodes and resamples in memory with PyAV under strict
frame and duration limits, and discards raw audio without writing it to disk.
Failed clips stay only in the browser tab's memory until retried or discarded
(unreferencing the `Blob` on completion, cancel or session switch; a page
reload loses them). Transcribed text is inserted into the draft composer for
review and is never auto-sent.

Per-machine speech dictionaries, local deterministic replacement rules and the
default polish toggle are stored as plaintext in `<home>/speech-profile.json`
(0600) and shared across paired devices inside encrypted `machine.info`. Local
replacements run entirely on the agent with zero network traffic. Optional text
polish is off by default and can be toggled in Settings; when enabled, raw audio
still stays strictly local, and only the transcribed text plus short vocabulary
and session identifier hints are sent to a non-persistent, tool-disabled local
Claude Haiku call (which may incur model usage and follows the provider's data
policy). A one-tap revert button restores the pre-polish local transcript.

## What encryption does not protect

- Browser private keys are stored in localStorage; cached conversations use IndexedDB.
  They are not separately encrypted at rest by trine.
- The agent stores private identity keys on disk and Claude stores its own history
  and credentials locally. Protect the OS account and backups.
- If a signed-in `codex` CLI is present, any paired device can read Codex's local sessions, account
  plan and limits through `codex app-server`, and run Codex on the machine, the same exposure as
  Claude. Ordinary sessions leave Codex credentials to the CLI. New Codex sessions default to full
  access, which means no approval prompts and no sandbox. Change the default in Settings.
  Read-only and manual workspace requests go to the browser. Workspace auto-review explicitly
  delegates eligible decisions to Codex and can approve operations outside the sandbox. Unattended
  workspace runs decline escalation. Set `TRINE_ENGINES=claude` to turn Codex off.
- [Long tasks](docs/LONG_TASKS.md) authorize future turns on the host, including while all browsers
  are offline. Every paired browser can inspect and manage them. Revoking the authorizing pairing
  stops further execution when the agent observes it. Home, database, transcripts and backups
  require local protection. A process with full access can alter host data and checks. Use a dedicated
  project, least privilege and trusted reproducible checks. Never rely on a passing project script
  alone to vouch for untrusted code. Network isolation and a separate home apply to verification
  commands even if the model was granted full access. Truncated diagnostics can reach the model and
  paired devices. Keep secrets out of goals, commands, output and files.
- `TRINE_LONG_TASK_CONTROL=on` lets the local OS account manage long tasks through the agent
  socket. A mutation also requires a one-use, request-specific marker in the private agent home.
  Anyone with that account's full privileges can grant full access. This opt-in is independent of
  ordinary session control. Protect the account and leave both interfaces off on untrusted machines.
- The same applies to a signed-in Antigravity CLI (`agy`, agent 0.32.0 or later): paired devices can
  list and read agy's local sessions and run agy on the machine through `agy acp`. Ordinary sessions leave agy credentials to the CLI. New Gemini sessions default to full access, which runs them in an agy
  process started with `--dangerously-skip-permissions` (no approval prompts at all); the default can
  be changed in Settings, and in the other modes approvals go to the browser. Set
  `TRINE_ENGINES=claude,codex` to turn Gemini off.
- When an engine was installed with apt, a paired device can make the agent run `sudo -n apt-get update`
  and `sudo -n apt-get install --only-upgrade -y <package>`. The commands are fixed and the package name
  comes from `dpkg-query`, not from the client. This only works if you gave the agent's user passwordless
  `sudo`, and such a user's sessions can already run anything as root. To limit it, allow only these
  two commands in sudoers. Homebrew runs as the agent's user.
- With Codex enabled, the agent asks `api.github.com` for the latest Codex release shortly after start
  and every 6 hours, and any paired device can run `codex update` on the machine, the same exposure
  as `claude update`. The request carries no session data.
- From agent 0.31.0, any paired device can turn on automatic engine updates (stored in
  `<home>/engine-auto-update.json`). While on, the agent runs the same update commands as the
  update button by itself whenever a version check finds a newer release, so a compromised or
  misconfigured release source (or apt / Homebrew repository) reaches the machine without a click.
  It is off by default.
- From agent 0.28.0, any paired device can restart Codex on the machine: the agent's own
  `codex app-server` and, when it is running, the machine's Codex daemon
  (`codex app-server daemon restart`). The agent refuses while a trine Codex session is busy, but it
  cannot see work in Codex clients outside trine, which the daemon restart may interrupt. It never
  starts a daemon that is not running.
- The agent keeps plaintext copies of received attachments under `<home>/uploads`
  (deleted with the session) and lets Claude read that session's folder without an
  approval prompt. Any paired controller can place files there.
- File viewing (agent 0.20.0+) lets any paired device read files in a session's
  working directory (plus bidirectionally verified linked git worktrees of that
  repository when the repository root itself is in scope, excluding ancestors of
  the working directory), plus the machine's trusted directories: those listed in the agent's
  `TRINE_FILES_ALLOW`, and (agent 0.24.0+) those in `<home>/files.json`, which any paired
  device can add or remove. This does not give a paired device more than it already has (it can
  start a session in any directory), but a trusted directory stays readable for every session
  and device until removed. `/` cannot be trusted. File bookmarks (agent 0.30.0+) are kept in
  `<home>/bookmarks.json` and sent to paired devices inside the encrypted `machine.info`; they
  are only shortcuts and never widen the browsable scope.
  File contents travel like attachments (encrypted relay blobs). The agent always
  refuses key material (`.env*` except templates, private keys and certificates,
  `.ssh`, `.gnupg`, `.aws`, `.git` internals, `.netrc`/`.npmrc`, the agent's own home, and
  from 0.24.0 `/proc`, `/sys` and `/dev`, where process environments can hold tokens)
  and checks symlink targets, but anything else in scope is readable. Set
  `TRINE_FILES=off` on the agent to disable it.
- From agent 0.27.0, any paired device can have the agent create a missing working directory
  for a new session (`mkdir -p` as the agent's user, after a confirmation in the browser). As
  with trusting a directory, this adds nothing a paired device could not already do through a
  session. The agent still refuses to create directories under key-material paths, its own
  home or `/proc`, `/sys` and `/dev`, checks symlinked ancestors and never uses `sudo`.
- A compromised frontend host can replace JavaScript and steal browser keys or plaintext.
  Same-origin hosting trusts the relay host to serve the correct frontend.
- A compromised paired device or agent can read content and send authorized operations.
- The agent's local control socket (`<home>/control.sock`, same OS user only) can
  start pairings and remove paired devices. Anyone who can use it can already read
  the agent identity; pairing still requires a human to compare the short code.
- Extensions (`trine-agent ext add`) run as the agent's OS user with no sandbox: installing
  one trusts its code as much as a Claude Code hook. trine only controls what an extension can make
  trine do (insert text, send a message, start a session, change session links, call back into the
  extension), per extension and per capability. The browser never runs extension code and renders
  extension text as untrusted data (no images, no raw HTML, https links only). Reading, refreshing or
  pushing an extension view never runs an action; actions run on the agent only after a click,
  through a single-use token bound to the device that received it. With "full trust" an extension's
  actions run without a confirmation prompt, including capabilities a later version declares.
  Any paired controller can change extension permissions for that machine.
- There is no forward-secrecy guarantee for long-term device key compromise.
- Agent permission settings and project/user Claude configuration affect execution.
  Enabling bypass permissions increases the authority of every paired controller.
  The web app starts new sessions with the default permission mode from Settings → New
  session defaults (`bypassPermissions` by default) without showing a permission selector
  on the new-session sheet; change the default in Settings or adjust a session in session
  settings if you want tool approval prompts.
- Any paired controller can rewind a session. Restoring code overwrites or deletes the
  files Claude edited since the chosen message, without a tool approval prompt. Sessions
  keep Claude Code file checkpoints (backups of edited files) in Claude's configuration
  directory.

## Removed Super Agent data

The Super Agent and its native controller were removed. Upgrading does not delete
their data. Old state databases, ledgers, notes, grant files and engine profiles
can still hold project material, transcripts and credential bindings, so keep
them private until you remove them as described in the
[archive](docs/archive/SUPER_AGENT.md#8-upgrading-and-manual-cleanup). The agent
still reads the hidden-thread index and old ledgers only to keep internal engine
threads out of the ordinary session list.

## Experimental recovery channel

The experimental recovery channel is separate from ordinary v1 connections.
Default relay databases remain at version 6. Explicit offline test provisioning
pins a registered agent signing key and a pairing revision and upgrades the
relay to version 7. Older servers refuse this database. Stop all writers
and sockets before provisioning. A protected machine cannot connect over
v1 or receive direct delivery. It stays offline for ordinary sessions.
There is no production enrollment or fallback. Never downgrade the version
or restore an older relay to bypass this restriction.

The experimental agent-only POST endpoint /recovery/v2 requires a bearer
token. Each response must echo a fresh request UUID, including on page and
receipt retries. Upgrade both experimental peers together. The previous HTTP
endpoint is retired. Ordinary WebSocket v1 remains unchanged. A new
lease invalidates earlier tickets. Each machine has one unresolved immutable
batch of retained ciphertext, queue records and high-water marks. Traffic
arriving later waits for the next batch. The relay preserves unresolved
rows across pruning. Queue expiry and recall are arbitrated at decision
time. A delivered queue state records a transport decision only. The relay
retains batch copies and receipts. At 1024 batches or 64 MiB of serialized
pages per machine, new batches stop pending operator review. Other retained
rows can still grow. Do not provision production machines.

An independent local receiver stores ciphertext, decisions, receipts and
per-sender cursors. It requires a dedicated witness and an injected trusted
sender history channel. Every paired sender signs its retained writes for the
cut, including an empty list. The receiver checks each signature, decrypts
with the pinned sender key and checks schema and envelope bindings.
The receiver stages pages before requesting decisions, commits decisions with
cursors, then confirms. On reconnect it revalidates an already staged batch
against the saved pages and witness without advancing the witness for that
check. A registration signature covers the sender’s attestation for the batch.
It cannot establish the verdict, execution outcome or freshness after a
coordinated rollback. Unknown coverage, a shared
legacy sender, uncertain witness state or storage errors block progress.
A matching manifest cannot establish history before pruning. The receiver
has no dispatch authority. An optional single-writer sender journal retains signed ciphertext in an injected key-value store until a machine-signed registration arrives. It does not enable automatic retransmission. No production witness or sender history service
is provided.

The [offline review tool](docs/RECOVERY-REVIEW.md) compares snapshots with
an independently retained checkpoint and records follow-up under local OS
account authority. It cannot release a hold, establish complete history after
a coordinated restore or verify external outcomes.

## First registration and additional machines

New agents require a local administrator-issued invitation, including on an empty
database. `TRINE_OPEN_REGISTRATION` is deprecated and ignored. Browser clients
cannot enroll using an invitation: they still require an authenticated agent's
pairing endorsement after manual short-code verification.

The trust root is OS/SSH access to the relay database. The local `agent:invite`
command creates a 256-bit random bearer credential, valid for 10 minutes by default
(1–3600 seconds configurable), scoped only to one new agent. There is no network
API for issuing invitations and no new administrator password. Anyone possessing
an unused invitation can enroll an agent; verify the relay/SSH host and deliver
it only through a trusted private terminal or SSH pipe. This remains a single-owner
service, not tenant isolation.

Only the SHA-256 digest, a non-secret revocation ID and expiry are stored. The raw
credential is printed once by the explicit issuing command; keep terminal scrollback,
clipboard history and recording private. The agent reads hidden terminal input
(or one stdin line), sends it only in the registration POST body over HTTPS or
loopback HTTP, refuses redirects, and does not save it. Do not put it in argv,
environment files, URLs, logs, proxy body tracing or bug reports. Protect host
clocks, database permissions and backups.

SQLite IMMEDIATE transactions atomically delete the valid invitation and insert
the device, including across concurrent processes. Failed writes roll both back.
A retry for an existing identical device ID/key/role returns `created:false`
without consuming another invitation, even after expiry; this does not grant an
auth token. Ed25519 proof of private-key possession is still required to connect.
Key/role conflicts and revoked identities are rejected. Revoke an unused invitation
by ID; revoking it after enrollment does not revoke the device.

Registration bodies are limited to 4 KiB, attempts to 20 per source/minute and 200
globally/minute, and outstanding invitations to 100. Invalid bodies consume the
attempt budget (oversized bodies are rejected first). Untrusted forwarded headers
are ignored; without a trusted proxy all HTTP sources share a conservative bucket.
Limits can temporarily deny enrollment under abuse; they do not bypass validation.
Existing agents authenticate without using the registration budget.

Upgrade the relay first (invitations in v4, replay protection trigger in v6), preserving existing device records,
tokens and pairing state. Previously enrolled older agents remain compatible;
unregistered older agents must upgrade to accept invitations. Old relay code
can reject the newer schema. Restoring a backup can lose newer decisions and
replay inputs. Follow [recovery isolation](apps/server/deploy/README.md#recovery-isolation)
before starting either service. A pre-upgrade empty relay must remain isolated until the secure version is
running. Restored backups can resurrect still-valid invitations: revoke all listed
invitations after restoration before restoring public access. See the
[deployment and recovery guide](apps/server/deploy/README.md#4-enroll-the-first-agent-and-pair-a-browser)
and [中文说明](docs/AGENT-ENROLLMENT.zh-CN.md).

## Lost devices and recovery

The optional offline `repair-state` command covers accidental in-place damage
after a quiet shutdown on the original filesystem. Its private checkpoint
contains paths and replay state. The digest binds those bytes to file metadata,
the installation path, identity, recipients and session flags. It cannot
authenticate local files against the account owner, prove a command's outcome,
or detect coordinated rollback. A cursor records reception only. Keep both
services isolated if the history is uncertain. Never restore repair files
from backups or remove a recovery hold to force the command through.
A successful repair leaves the agent offline. On reconnection the relay can
still deliver pending inputs, including requests to change session settings.

Stop the agent and restrict relay access if a paired device is compromised.
`trine-agent devices revoke <device>` removes a browser from one agent's recipient
list (the agent stops encrypting for it and drops its messages), but does not
revoke its relay registration or tokens. There is no complete end-user
revocation/recovery workflow yet. Do not assume clearing
a browser's storage revokes its old keys or tokens on the other endpoints.
For a conservative reset: stop all components, back up state securely, replace
the relay database and all trine agent identity/recipient state, clear each
browser's trine site data, then enroll and pair again through the protected flow.
This loses trine pairing/cache state; preserve Claude's own transcript directory.
If an OS account or provider credential was compromised, rotate those separately.

## Deployment hygiene

Use HTTPS/WSS, verify both pairing codes, keep real environment files outside the
checkout, and restrict file permissions. Trust forwarded IP headers only behind
a trusted reverse proxy. Never serve the repository root, agent home or a database
as static web content. Backups include sensitive metadata and must remain private.
Do not publish logs, QR payloads or real transcripts in bug reports.

The tests and CI are useful checks, not an independent security audit or a claim
that this project is suitable for high-assurance environments.

### Local session commands

`TRINE_SESSION_CONTROL=on` lets processes with access to the agent's local control socket create sessions and submit prompts. This includes tools invoked by a model under the same OS account. Prompts can trigger paid calls and tool execution with the target session's permissions. The full-access flag confirms intent but cannot authenticate a human. Leave this option disabled (the default) if those processes are untrusted. The CLI badge identifies the submission path only.

Origin metadata stays out of prompt text. The local origin index stores engine,
session and message IDs. Trine retains CLI badges on saved timeline events.
Gemini native replay lacks stable user message IDs, so it cannot restore these
badges on its own. An absent badge does not establish human authorship.

### Optional Claude titles

Before enabling `TRINE_AUTO_TITLE=on`, review the [agent configuration](apps/agent/README.md).
The agent sends up to 1200 code points of the first user text, potentially including
secrets, to a separately configured HTTPS provider. This paid request is outside
relay encryption and SDK session totals. Generated names can appear in local
session metadata, paired clients and lock-screen notifications. Protect the
dedicated API key like other service credentials.
