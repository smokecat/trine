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
  The web app preselects `bypassPermissions` for new sessions by default; change it in
  Settings → New session defaults if you want tool approval prompts.
- Any paired controller can rewind a session. Restoring code overwrites or deletes the
  files Claude edited since the chosen message, without a tool approval prompt. Sessions
  keep Claude Code file checkpoints (backups of edited files) in Claude's configuration
  directory.

## Super Agent development boundary

Without a registration the CLI enables a paired-device message workspace.
Its plaintext history and epoch marker are separate from registered stores.
Protect both with the agent home. Any paired client can read these messages
and change the machine switch. The default workspace has no execution policy.
Removing a registration from startup does not transfer its history.

The optional [native controller](docs/NATIVE_SUPER_AGENT.md) adds authority
to a local message or automatic subscription workspace only with a private
`TRINE_SUPER_NATIVE` grant. Every current and future paired device can see
the native ledger, request model calls, answer questions and approve actions.
Review all pairings and configured roots. A controller can send material
to its provider and selected reviewers. Prose instructions and model
reviews are untrusted. Enforce boundaries with machine confirmation rules,
read-only requests, dedicated profiles and minimal file grants. SSH grants
allow a fixed reader under an existing trusted alias. Separate long-task
permission can enable local writes under the ordinary Codex account.
Protect plaintext native history, audit records, engine profiles and
project data in the agent home. Check and pause ongoing long tasks
separately before disabling or rolling back the controller.

A **version 2** native grant defaults to full OS-user access for chat
controllers and workers. Native shells and network operations can bypass
Trine's file reader limits and Trine confirmation rules. Set
`engineAccess` to `restricted` to enforce those limits. Work in a dedicated
account and treat every authorized engine and paired device as trusted
with that account. Automatic routing can send matching project notes and
prior turns to different providers. Identity labels select registered feeds
and cannot authenticate the upstream data. Version 1 keeps restricted tools.

Full access is not contained in any way. The engine is an ordinary CLI
process of the service account with its real home directory, login, SSH
keys and agent, rule files, skills, MCP servers, plugins and hooks. It is
as trusted as an ordinary session in its most permissive mode, and every
paired device can start one. Consequences to weigh before enabling it:

- Hooks, MCP servers and plugins configured for the account run inside
  these turns and receive their prompts, including project notes and
  earlier turns that Trine supplies.
- Provider credentials in the agent's environment are removed only for an
  engine whose account is pinned with `cliAccounts`. Otherwise they pass
  to the engine and can select another account or billing route.
- Trine stops asking the owner to acknowledge uncertain effects of a
  full-access group. The next attempt is told what may have been left
  behind. That is an instruction to a model, not a guarantee.
- A project can be bound to a directory of the machine without a `roots`
  entry. The checks on that path decide where Trine starts an engine or a
  long task. They do not restrict what a full-access engine can read or
  write.
- Editing the directory lists, routes or limits of a full-access grant no
  longer cuts history recall or stopped groups, because none of them
  limited such an engine. Changing the access level, `autonomous`,
  `confirm` or an account fingerprint still does.
- Controller and worker threads are hidden from this agent's session list
  and per-session operations. They remain in the account's CLI history,
  readable by the ordinary CLIs and by anything else with access to it.
  The index of hidden threads, `super-native/internal-sessions.jsonl`,
  reveals which sessions were internal and belongs with the other private
  state in the agent home.

The optional [CLI login binding](docs/NATIVE_ENGINES.md#reuse-a-local-cli-login)
lets every pairing consume the selected ordinary subscriptions. The agent
checks private login files and passes access tokens to isolated restricted
processes. A full-access process uses the ordinary login in place and the
agent only compares its account identity.
Protect child environments and temporary agy token files. A compromised
host or CLI defeats this isolation. The `autonomous` option permits
unattended actions within the grant unless explicit confirmation rules
apply. Manual long-task acceptance always requires human approval.

In automatic subscription mode **every current and future paired device**
can see existing topics, messages and task results, change the shared switch
and send tasks that consume subscription quota and may incur charges.
Review pairings before upgrading. Shared messages may already contain pasted
material, briefing excerpts or source reports. Every existing and future pairing
can access [configured resources](docs/SUPER_AGENT_SUBSCRIPTIONS.md#sharing-access),
edit project memory, submit registered source and manage briefings and
follow-up rules. Revoke the pairing to stop access. Data already delivered may
remain on the device.

In automatic subscription workspaces, [follow-up rules](docs/SUPER_AGENT_SUBSCRIPTIONS.md#local-follow-up-rules)
can monitor linked task states and project checklists while clients are offline.
The agent interprets a closed set of local reads and conditions. Approval
binds the interpreter version, topic, plan, source scope and local report
destination. The agent checks the approving pairing on each tick.
A trial or approval cannot add access to external paths, tools, accounts,
model calls or external writes. Treat checklist counts as untrusted claims.
Authorized devices can replace a rule after a fresh trial and confirmation.

Automatic workspace access also includes versioned project documents and
all Markdown under operator-approved [external roots](docs/SUPER_AGENT_SUBSCRIPTIONS.md#authorize-local-material-on-linux).
In automatic planner mode the host can also create shared project documents
without overwriting existing spaces. Optional [remote grants](docs/SUPER_AGENT_SUBSCRIPTIONS.md#authorize-remote-excerpts)
permit SSH reads of specified file excerpts and disclosure to the active
planner provider without per-turn confirmation. Treat every pairing and
every planner input as capable of triggering these reads. Use trusted hosts
and only grant files approved for external sharing.
Local roots and remote grants default to empty. Only grant trusted paths. Preview sends content
to the requesting device, which can copy it or submit it to subscription
providers. No filesystem isolation protects against a malicious local user
with write access to trusted state.
Protect the registration and grants separately from ordinary backups.
Revocation cannot retract information already transmitted.

The [text pilot](docs/SUPER_AGENT_PILOT.md) requires explicit machine registration,
one pinned pairing and local confirmation for every external request. Only the
operator command needs the dedicated API credential. Approval discloses the
displayed context to Anthropic and can incur charges without a dollar cap.
Keep the operator database outside agent backups. It holds plaintext prompts
and replies during handoff, plus a durable turn log and a continuity witness.
A shared user account or simultaneous rollback of all state defeats this boundary.
Use a trusted local terminal and host.

[Subscription text collaboration](docs/SUPER_AGENT_SUBSCRIPTIONS.md)
pins an initial pairing and three account fingerprints. In manual modes, the designated
approver (a local operator by default, or the pinned device for an explicit
mobile registration with a trusted embedded host) must
approve the task context for OpenAI and Google, then separately approve
forwarding the context and both results to Anthropic. The trusted host
enforces identity, tool isolation and subscription-only invocation.
Strict registrations require available quota with native retries and overage
disabled. New mobile registrations can opt into reviewed dispatch. Both
previews then warn that quota and overage settings may be unknown and
native retries may incur charges. Known exhaustion or enabled overage still
blocks dispatch. A separate automatic registration lets each paired device
authorize model dispatch by sending a task. Local-rule text excludes
history. Main-agent mode can share up to three recent turns from the
same topic and project scope with the selected planner and any authorized
quota fallback. A leading matter label narrows history to that label.
It does not grant access or hide tasks from authorized devices. Opting in
to planner reuse can put a configured backup first for a labelled turn.
Worker assignments can include context from those turns.
Each participating provider can receive the attachments selected for
this send. A replacement resubmits the original request text with the
amendment. An explicit parallel step amendment can reuse a returned
sibling answer with the same merge provider only within the original
topic and project scope. Neither turn may include attachments. Branch
answers are held in memory for reuse. Assignment and result hashes
remain in the registration database. Previously issued calls can still
incur charges. Up to five managed turns can overlap. Four can hold
model capacity at a time, including at most three worker groups, each with independent account evidence and
the original submitting connection and pairing. Automatic mode tolerates
unknown quota, unknown overage settings and native retries without prompting.
The agent cannot independently verify host declarations.
Unverified usage and potential overage charges remain operator risks.

The optional Linux subscription driver reads a single private login per
operation, checks the local account identity and uses a temporary home.
It also reads selected fields from the local Claude profile and usage cache.
The CLI runs with network access and its own credential. Trust the installed
CLI, the host and the account holder. Namespaces limit local file access.
CLI tool switches, deny rules and hooks do not enforce network destinations.
A compromised CLI or settings owner can violate these assumptions.

A separate [source registration](docs/SUPER_AGENT_SUBSCRIPTIONS.md#subscription-development)
lets each authorized device share the listed source bytes with all three
providers using an explicit development action. Review the exact files
for secrets and third-party data before registering. Input files, worktrees,
patches and verification records remain plaintext on the host. The pinned
verification program runs without login mounts or external network. It
must treat model output as untrusted. Review and acceptance never authorize
a merge, push or deployment.

The [development team integration](docs/SUPER_AGENT_DEVELOPMENT.md) is
available through a trusted host registration. The CLI accepts an explicitly
provisioned offline team on Linux. All paired devices may enable it, submit
goals, see shared topics and approve checks. Never register it for a machine
with untrusted pairings. The operator approves the exact project and the
transfer of goals and preparation results between the three roles. There is
no default provider. No provider credentials or project checkout are mounted.
An optional offline `sourceFile` or `sourceFiles` registration authorizes the three local
workers and both local suites to receive the selected working copy bytes.
Keep secrets out of all selected files and protect their retained plaintext copies.
The host must protect the pinned executables, Python sources, Git metadata
and runtime against concurrent changes and independently qualify isolation.
The provider shares a private network namespace with its worker and confirms
the returned bytes. The offline driver buffers a bounded generation and
rejects tool events before forwarding the text stream to the CLI. This
depends on trusted programs using that driver in the shared namespace.
Local confirmation cannot prove model identity,
tool safety, correctness or billing. In default local mode both check keys share
one operator database and trust domain. A compromised operator can forge
both verdicts. Optional detached checkers keep private keys in separate
processes and pin both public keys, socket paths and owner UIDs. Each
checker signs only its own suite result and reconstructed file snapshot.
Protect socket directories and run distinct OS accounts for custody
separation. A shared account can read both keys. The checkers trust the
agent for approval context and cannot establish that a human approved it.
Preserve this database independently of the agent's offline-team directory.
Local execution runs in isolated Linux processes. A metered
adapter needs its own enforced limits, authorization and settlement service.
Machine registration and live provider qualification remain separate.
It adds no network calls or model charges on upgrade. Its separate SQLite
database contains plaintext topic titles, messages, goals and candidate outputs
when enabled. Back up a consistent SQLite snapshot and the separate
`super-agent.epoch` file together. Schema 14 refuses a missing or mismatched
marker before recovering tasks. An older copy from the same epoch can still
pass this check. Keep restored copies offline until outstanding operations
have been reconciled. In the test prototype, paired devices can read any topic while the feature is
enabled. Topic boundaries keep messages separate but grant no access controls.
While enabled, the agent also shares project display names, IDs and environment
revisions with paired devices. Use non-sensitive display names. Raw candidate
outputs and environment fingerprints stay on the agent.
In tests, creating or explicitly retrying a task can start an injected synthetic executor after the
agent checks the settings revision and project environment. Posting messages
and linking existing tasks do not start work. A project may bind two additional
synthetic workers to prepare implementation and sample data concurrently.
Only the integration worker receives both intermediate results in memory.
The registry defaults to empty. Each store also starts with no executor
admissions. Trusted test setup supplies a separate machine probe for each
instance. It must confirm identity, private history and process isolation,
disabled tools and disabled native descendants. The agent checks the same
project, environment revision, fingerprint, run function and expiry before
dispatch and before accepting results. Revocation takes effect at the next
check. It cannot undo work already started. The bundled tests use synthetic probes.

If a preparation worker and the integrator differ in engine ID or account
ID, the worker admission must include two independent trusted local policies.
Existing cross-boundary registrations with only a handoff policy must be
renewed. The team cannot start if either policy is missing. Workers sharing
both IDs retain their local defaults and still honor any configured policy.

Before reserving either preparation call, the agent checks goal dispatch
for the whole team. Each policy must explicitly approve its worker's task,
attempt, worker ID, role, project, environment revision, source and destination
fingerprints, and exact UTF-8 goal digest and byte count. The source is the
task's integration identity. A denial stops both workers. Planning may already
have incurred costs. Retries require a fresh decision.

The separate handoff policy checks the reverse transfer before integration.
It receives the same identifiers and goal digest, plus the intermediate text's
digest and byte count. Both preparation records must still match when
integration starts and returns. Denial prevents integration. Completed
preparation can still incur charges.

These checks rely on machine probes to distinguish providers and
accounts. They do not inspect content, authorize real provider access or
enforce network isolation.

A separate test fixture simulates one local commit action during a running
team step. It accepts only a synthetic callback and machine-supplied probes.
Its 60-second tickets bind the task, plan, step and attempt, project and
environment, account, change, target, resource version and permission scope.
The first authenticated decision wins. The fixture checks the approving
device's connection generation and live step again before invocation.
The worker waits for a committed decision. Expiry, cancellation, fixture
shutdown or loss of an injected approval channel wakes a pending worker
and invalidates unused approval. A connection abort signal is optional
in local tests. Without it, identity changes are detected on recheck.
A timer cannot cancel an action already invoked. Capacity remains reserved
until both parallel workers exit, including any ignoring cancellation.
Candidate acceptance tickets cannot approve actions. Neither the paired
protocol nor production executors expose this simulation.

A dedicated single-writer test database records opaque identifiers, digests,
timestamps and status. It commits an unknown outcome before invoking the
callback. Only explicit success completes the record. Unknown outcomes
block further simulated actions on that task, including after a retry.
Completion blocks repeating the same target and change on the task.

The simulation requires a dedicated witness slot in a separate storage
domain. Creating a ledger requires an empty database and an unused slot.
Existing unwitnessed test databases cannot be enrolled. Reopening checks
the schema, ledger identity, writer and every ticket against the independent
digest before revoking unused approvals and replacing the writer. The
fixture scans the full ledger on each transaction. It advances the witness
before committing changes locally and rechecks it before invocation.
A mismatch or unavailable witness stops the writer and wakes waiting
workers. A local commit failure after witness advancement requires manual
investigation. Never reset the slot from the action database.

This protects against rollback of the action database alone. Restoring
both storage domains together defeats the check. Reopening a witnessed v1
or v2 ledger verifies the original digest before adding any missing tables
and advancing the same slot to v3. Older writers cannot reopen v3 ledgers.
Creation or migration pins the optional receipt public key, including its
absence. A subsequent open must match that choice. Pre-upgrade actions
lack receipt challenges and cannot acquire receipts retroactively.

Fixtures without a receipt key retain their boolean callback. With a receipt
key, the ledger commits a fresh challenge alongside the unknown outcome.
It binds the ticket, approved scope, controller, operation and receipt key.
The callback receives that challenge. Completion requires a separate
Ed25519 signature over the challenge, action, outcome and result digest.
The receipt key must differ from the local review key. The fixture checks
the live scope, approving identity, cancellation and deadline again when
accepting the reply. Only live completion permits handoff.

A valid signature for a stale invocation or a later submission can be
recorded once as historical evidence. This leaves the outcome unknown
and the task blocked. The witness covers the challenge, result digest,
signature and historical flag. New evidence invalidates an outstanding
review revision and preserves any recorded review.

After a callback exits without a confirmed outcome, a local operator can
record one signed decision to mark the ticket reviewed or stop follow-up.
The machine must supply the review public key. The signature binds the
ticket, inspection revision and decision. Reopening changes the writer
and invalidates outstanding inspection revisions. A separate table retains
the decision, revision, timestamp, public key and signature under the same
witness. Either decision leaves the outcome unknown and the task blocked.
The signature authenticates a synthetic signer's assertion. The fixture
cannot establish whether an external system changed or isolate real tools.
It does not migrate task storage or change the text pilot.

The agent recomputes each role's fingerprint from the approved root, working
directory, resolved directory identities, project, role, account identifier,
engine version, configuration and policy. The probes supply synthetic identity
and configuration data. The agent checks lexical and resolved containment in
temporary directories. Raw observations stay in memory on the machine. The
agent stops dispatch when stored fingerprints no longer match. These checks
cannot detect every filesystem identity reuse or changes between observations.

An optional synthetic Git binding pins the approved main repository and the
working tree root. The agent checks directory identities and compares bounded
Git pointers in both directions without using them to discover more roots.
It binds the branch name or detached HEAD and a machine-supplied commit ID.
Uncommitted edits can leave this fingerprint unchanged.
Remote, author and signing identities are injected test values. The verifier runs
no Git process and reads no user Git configuration. Tests use Git with
isolated configuration to create temporary histories.

Admission relies on trusted in-process code. A separate Linux test runner
can run a fixture with a fake provider inside a fresh bubblewrap namespace
and transient systemd user service. It checks memory and task limits before
sending input and waits for the cgroup to disappear after dispatch. Abort
requests stop the unit. A manager deadline limits runtime after launcher loss.
The runner cannot settle charges, authorize tools or prove account isolation.
Its read-only mounts and command must come from trusted test setup. Run the
optional integration tests with TRINE_TEST_CGROUP=1 on a compatible host.
The same runner supports explicitly registered offline team roles and
machine-pinned verification programs. A trusted host must restrict all mounts,
enforce the registered identity and protect signer keys. Development-mode
clients can approve a designated staging read for a candidate through the
encrypted machine protocol. No paired device can supply a command or path for that staging read.
The trial commit action stays local to tests.
Tests can inject synthetic planning callbacks per environment. Paired devices
see local model aliases, synthetic version labels, tiers, input byte counts
and reserved call counts. An optional synthetic adapter can enforce an
additional planner budget using token counts and integer micro-US dollars.
Paired devices can request synthetic planner totals and the latest call’s
token counts, reservation and settlement over the encrypted task channel.
Devices can separately request synthetic task totals, including planning,
execution and verification. These show the initial limit, settled and reserved
amounts and counts of pending and unpriced calls. Per-token rates and
individual worker charges stay on the agent.
Metering requires a trusted
preflight counter, known rates and an enforceable output limit. The model
cannot report usage through its response. Missing settlement leaves the
full reservation in place, including after restart. These tests do not
authorize paid calls or connect a billing service. Use non-sensitive labels. Explicitly marking a
message as project reference material stores an additional plaintext copy in
the local context index. Only planning for tasks originating in that topic
and matching the project and environment can include this reference. Ordinary
messages are excluded. A local synthetic policy can request older references
by ID and version, including explicitly marked first-sentence excerpts.
An opt-in local keyword search can add up to four older full references
from that same scope to the planning input. Search uses the task goal,
adds no model call or persistent copy, and is disabled by default.
The index caches excerpt offsets. A synthetic policy can also explicitly
select a complete group of 12 references for extractive summarization.
On a cache miss this costs one additional planning call within the same
limits. Only current originals are sent to the injected callback. The
agent stores selected plaintext quotes, categories and source versions
in the local index across restarts. It checks the quotes against the
originals, but a quote may lack context or be misclassified. Summaries
grant no permissions. Editing or withdrawing a source invalidates the
affected cached summaries and attempts that used that group.
Removing a record retains its scope, ID
and version to prevent stale references from matching a replacement.
Any paired device can correct or withdraw project
references. Changes invalidate dependent plans, candidates and approvals.
This does not erase earlier backups, offline copies or already sent inputs.
Planner answers and clarification questions may quote those inputs. They
are stored as plaintext in the originating topic and shown to paired devices.
Invalidated replies remain in local storage. The agent returns a placeholder
on subsequent reads. Replies are never indexed as project references.
The planner can block dispatch or request escalation.
It cannot change worker bindings, tool permissions, goals or acceptance checks.
No production provider or paid account is connected.
Any paired device may revise or cancel tasks and decide pending synthetic
verification requests. Approval grants two local test callbacks one read of
the goal and candidate. It grants no tool or network access. Approval tickets
expire within five minutes, bounded by the task deadline and the earliest
executor evidence expiry. Replacing or renewing a participating executor's
admission invalidates approval. Restart and disable revoke pending tickets. Prior goals
and verdicts remain in the local database after revisions.
The agent stores a SHA-256 digest of each synthetic candidate, its task,
environment and reference versions. It binds both verdicts to that candidate,
the approval ticket and the registered callback pair. Digests and bindings stay
on the agent.

New team candidates also bind all three step attempt IDs and the ordered
SHA-256 hashes of both preparation outputs. The store retains those hashes
locally. Short or predictable inputs can be guessed from their hashes.
The original intermediate text is not retained as a separate artifact.
A matching digest cannot establish how the integrator used an input.
The agent rechecks the successful step records against the candidate during
approval, verification, delivered reads and recovery. Earlier team deliveries
retain their original checks. Pending legacy team candidates require a retry.
Older agents cannot validate the new team format. Keep a consistent backup
before upgrading. The single-worker format is unchanged.

By default, checks cover only the returned text. On Linux, trusted test
setup can also supply two private export directories per attempt. Both checks
receive the same immutable file contents, relative names, modes, commit IDs
and check versions. Those contents remain local. The digest covers both
trees, and the agent reads them again before accepting a verdict or showing
a delivery. The agent also binds the canonical roots and filesystem identities
of directories and files. A replacement with identical contents requires fresh
verification. Absolute paths and identity metadata stay out of check inputs.
Older experimental file exports without this binding require an explicit retry.
These observations cannot guarantee an atomic snapshot of a changing tree.
Unavailable or invalid exports block verification. Commit IDs
are supplied by the machine. Tests may also supply raw Git commit bodies.
In this mode the agent reconstructs both Git trees from file bytes, names
and executable bits, checks the object IDs and requires a single direct
parent. It accepts a limited unsigned commit format and modes 0644 and
0755. Empty directories have no representation in Git. Commit bodies stay
out of check inputs. Raw bodies alone cannot establish repository ownership.

A separate Linux test mode reads those bodies from the admitted integration
repository. The baseline must be its main checkout at the pinned commit.
A detached linked worktree must hold the candidate. Both checkouts must
match the private exports, including executable bits, with no extra files
(even ignored ones). The verifier compares both indexes and all required
commit, tree and blob objects in the common object store. It supports loose
SHA-1 or SHA-256 objects, loose branch refs and ordinary v2 indexes with at
most the cache-tree extension. Missing or unsupported evidence blocks checks.
Changing modes invalidates prior evidence. Use small, trusted, quiescent
fixtures only. These synchronous reads cannot prevent concurrent filesystem
changes, authenticate authors or remotes, or protect against replacement
of the entire database.

Trusted setup can ask the store to generate both exports when it first
records a candidate. It validates checkout paths and executable bits against
the indexes and commits, then writes verified blob bytes under a new private
attempt directory in the Super Agent state folder. The two copies can use
up to 2 MiB of file contents per attempt. They may contain sensitive project
files. Checks receive only the in-memory snapshots. A retry gets a fresh
directory. Reads and restarts never regenerate missing evidence. A failed
write or rolled-back transaction removes only the newly created directory.
A process crash can leave unreferenced files. Keep this state private and
separate from any executor's accessible directories.

Trusted Linux test setup can set cumulative limits on generated attempts,
regular files and logical bytes when opening the store. By default there
is no cumulative limit. With limits configured, each new export requires
a bounded metadata scan under the store write lock. Unsafe or excessive
trees and over-budget additions block creation. Both copies count even
when their contents match. Logical bytes exclude filesystem overhead and
cannot guarantee free space. Existing evidence remains readable under
lower limits. Supplied snapshots and Git worktrees stay outside the reserved
`export-` namespace. The machine-only inventory counts incomplete and
unmatched directories too. An attempt ID match alone cannot establish
origin or integrity. The schema 16 witness does not cover candidate rows.
There is no automatic cleanup or inference that an unmatched tree is safe
to delete.

Test setups can require a separate signed check archive. Machine setup
pins a distinct Ed25519 public key, method version, ordered list of required
IDs and SHA-256 of a UTF-8 file check program per role. The built-in
interpreter checks the exact program bytes against the pin before use.
Programs can compare an exported file's digest, verify that its bytes and
mode are unchanged, or check that a file is absent. They cannot run project
code. Both signatures bind the attempt, candidate, approval, role, method,
item results and verdict. The agent repeats these checks on delivery, reads
and restart. Missing or changed evidence blocks delivery. Earlier signed
candidates need a fresh attempt. No historical verdict is upgraded in place.

The interpreter, program loaders, required items and key provisioning are
trusted machine inputs. These checks cannot prove that separate people
control the keys or that an external test suite ran. The archive contains
item IDs and results. Keep IDs free of secrets and paths. No checker private
keys are provisioned by default.

The local delivery report rechecks both positive and negative signed
verdicts for the current attempt. Missing or inconsistent evidence leaves
the affected role unverified. A verified rejection can coexist with passing
file items. The report cannot authorize delivery or restore an approval.
Its scope is limited to file checks. It makes no claim about project tests,
merges or releases.

In test mode, a paired browser can request file checks for one task revision
over the encrypted task channel. It receives each role's verdict and ordered
item outcomes. Attempt and item IDs, file paths, programs, signatures and keys
stay on the machine. The agent verifies the evidence. The browser cannot
independently verify signatures. Opening a report and refreshing it can cause
local file reads and signature checks without running models or project code.
The paid text pilot does not offer these reports.

Upgrading to schema 15 retires pending and delivered candidates
without original digests. If a delivered candidate or its report becomes
inconsistent while the agent is running, task reads return unavailable.
Reopening the store moves the task to waiting. Prior verdicts remain historical. Retrying requires
an explicit command.
Fresh test stores can opt into schema 16 by supplying a separate,
machine-specific witness with durable compare-and-swap semantics. Default
stores stay on schema 15. Existing stores cannot opt in retroactively.
Opening a witnessed store checks the ordered command receipts against the
independent checkpoint and fences older writers. Each new command and
execution claim advances the witness before local commit. An uncertain
advance blocks further claims. Keep both sides for manual reconciliation.
Never reset the witness from a backup of the agent. This experiment cannot
detect coordinated rollback, prove relay completeness or certify external
effects. No production witness is configured. A SQLite witness adapter supports
explicit provisioning and durable compare-and-swap on a dedicated connection.
Separate files on the same restored volume do not supply independent evidence.

The optional local turn ledger requires a one-time signed owner intent and
a separate meter signature bound to the attempt, environment, input, ceiling
and output digest. New metered team approvals also pin the tariff and token
limits. The ledger rechecks these limits, the calculated charge and any
previously observed result digest on late settlement. Older approvals
without a tariff retain their original ceiling-only price check.
Missing results remain unresolved. A signed manual review
can record follow-up without approving work or settling money. Late receipts
reopen review. The ledger retains metadata and digests, which may reveal
low-entropy inputs. Keep it private. The tests use synthetic keys and charges.
Provider-side hard limits and production identity verification remain required.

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

Keep the database inside the private agent home. A separate history directory does not
restrict filesystem access. Before enabling an executor, verify its identity,
history isolation, tool restrictions and child process policy for that exact
environment. Ordinary session permission defaults do not authorize task execution.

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
