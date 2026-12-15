# Super Agent development teams

This branch provides an opt-in agent integration for a fixed development task.
It has no default project, engine, account, command, receipt signer or tariff.
An upgrade creates no tasks or provider requests. The standard agent can
open one registered offline team. The paid text pilot remains separate.

For an online workflow with a pinned device and existing CLI accounts,
see [subscription development](SUPER_AGENT_SUBSCRIPTIONS.md#subscription-development).
Its source registration, verification and acceptance are separate from
the offline team described here.

## Offline CLI registration

This is a development mode for a trusted Linux host. All paired devices can
enable it and initiate work. Use a dedicated test identity. A registration
pins one Git project and one fixed workflow. A deterministic local planner
forwards the goal to Codex app-server and agy ACP in parallel. Claude Code
receives the goal and both results. The fixed planner ignores topic history
and project references. No checkout is mounted. By default the single output is a
private text candidate. A new registration may instead select a single
source file for a private replacement candidate. It is never applied, merged or deployed.

The host needs a user systemd manager, cgroup v2, bubblewrap, Python 3,
the executable `native-turn.py` alongside the agent sources, and three
self-contained native binaries. Each process gets a fresh isolated home
and loopback network. No cloud credential or ordinary CLI session is used.
Supply your own trusted offline provider and two different verification
programs. No production model, remote provider URL or model weights ship
with this mode. Local compute and storage are consumed without a provider
billing integration.

### Operator inputs

Use canonical absolute paths. Keep the agent home, registration directory
and Git project disjoint. Use a private registration directory (0700),
outside ordinary backups. Keep the manifest, provider, profile and both
verification programs private (0600, single link, at most 64 KiB each).
Protect all inputs against replacement. Use a main checkout with a loose
branch ref or detached HEAD, one local origin, author name and email, and
signing key. See [workspace registration](#workspace-registration).

The UTF-8 JSON manifest accepts only these fields.

| Field | Required value |
| --- | --- |
| `format` | `offline-team-v1` |
| `projectId`, `revision`, `label` | UUID, positive integer, non-secret display name up to 120 characters |
| `directory`, `expiresAt` | Main checkout and a future Unix timestamp in milliseconds |
| `profile` | Path to a non-secret local identity descriptor, used only for hashing |
| `sourceFile` (optional) | A project-root source filename in `path` and its lowercase hex `sha256`. Incompatible with `checkers`. |
| `sourceFiles` (optional) | Ordered array of two to four such entries. Cannot be combined with `sourceFile` or `checkers`. |
| `provider` | Path to a trusted Python program implementing the local protocol below |
| `review`, `tests` | Paths to distinct Python verification programs |
| `checkers` (optional) | Both `review` and `tests` endpoints, each with a numeric Linux `uid`, absolute Unix `socket` path and Ed25519 `publicKey` |
| `codex`, `agy`, `claude` | Each has exactly `binary` (executable path), `version` (operator label) and `model` (CLI identifier). Use `default` for agy |
| `isolation` | `private-tool-free-no-descendants` |
| `transfer` | `goal-to-both-and-results-to-integration` |

Only attest isolation after qualifying these exact tools and the provider.
The labels are operator declarations. Registration pins binary bytes and
checks file identity and timestamps during use. It cannot certify which
model an adapter serves. Do not allow tool responses, native subagents or
outbound access. Each binary must be at most 1 GiB. An ordinary account
login cannot substitute for the offline provider.

### Provider and checks

The worker runs Python in isolated mode with the provider file, role and
model as arguments. The provider must bind to an ephemeral IPv4 loopback
port inside that namespace, print the decimal port and flush. Serve Responses
SSE under `/v1` for `implementation`, Gemini streaming for `samples` and
Anthropic Messages for `integration`. The driver proxies one generation per
worker to the registered local program. It handles Anthropic token counts
separately and rejects agy's Flash Lite auxiliary request locally. Incoming
HTTP bodies and provider responses are each limited to 1 MiB. The driver
forwards the request body with JSON content type, without client credentials.

Return at most 8192 SSE events with one JSON data line per event, optionally
preceded by its event name. The driver buffers the entire response before
releasing it to the CLI. Use text deltas and a completed assistant message
for Responses, one text candidate ending in STOP for Gemini, and text blocks
ending in end_turn and message_stop for Messages. The Responses and Messages
model labels must match the registered model. Unknown event types, tool
blocks, incomplete finishes or a second generation fail the turn. The
extracted text must match the CLI output exactly. Only this restricted
protocol is supported. Changing the pinned driver invalidates previous
registrations. Follow the fresh registration procedure below.

On a successful text completion, print
and flush the lowercase SHA-256 of the exact UTF-8 answer followed by LF.
Reserve stdout for these two lines. The worker compares the digest to the
native response, then stops the provider. A missing or different digest
prevents delivery. This is a check within one trust domain.

Each turn has 45 seconds and 8192 UTF-16 code units for each input and
output. The integration input must fit both artifacts and the goal together.
The task has five minutes including approval and at most six calls across
planning, execution and checks. A spent budget can require a new task.
Only two workers may run concurrently for this environment.

After explicit approval the two isolated checkers receive the suite input
described below. The baseline contains a `project` marker and the candidate
adds `candidate.txt`. The commit fields identify the registration and
attempt digest for this private export. They carry no Git provenance. Have
each checker inspect the candidate independently and emit exactly
`pass` or `fail` plus LF. Never execute untrusted output as the verifier.
Omitting `checkers` preserves the original local mode. The agent signs
both results with keys held together in the registration database.

### Single-file source candidates

On a fresh offline registration, set `sourceFile` only for non-secret source
you authorize all three workers and both local checking programs to read.
Use an ASCII basename starting with a letter, digit or underscore and ending
in `.py`, `.ts`, `.js`, `.go` or `.rs`. The file must be owned by the agent
user, single-linked, nonempty UTF-8, at most 4096 bytes and unwritable by
group and others. Symlinks and subdirectories are rejected. Pin the actual
working copy bytes, including any local changes. Git tracking is not checked.

The request JSON gains `source` with `path` and `text`. It counts against
the existing input limit. Configure integration to return the complete
replacement as plain text. The agent writes the original into the private
baseline and the replacement under the same filename in the attempt
directory, in place of `candidate.txt`. Both exports retain the project
marker. Check the before and after entries by name in both programs.
A change to the pinned source blocks further use. Create a fresh registration
for a changed baseline. No patch is applied to the checkout.

The source and replacement persist as plaintext in the private team state.
Protect retained attempts and backups. Older agents reject this manifest.
Existing registrations keep the default behavior.

### Multiple source files

For a small coordinated change, use `sourceFiles` with two to four
distinct project-root files. The same authorization and retention rules
apply to each file. Names must be unique even when case is ignored.
The total source limit is 4096 bytes. JSON escaping, goal and artifacts
also consume the existing worker input budget.

Workers receive `source.files`, an array of `{path, text}` in registration
order. Integration must return a JSON array of complete, nonempty replacement
strings in that exact order. Include unchanged files. At least one file must
change. The agent assigns paths from the registration and rejects incomplete
arrays before writing a candidate. Both suites should check every relevant
file and their relationships. A changed baseline invalidates the registration.
There is no automatic checkout write, merge or push.

### Separate checker processes

To keep signing keys out of the agent, use a new registration with
`checkers`. Run each checker on the same Linux host under its own
account with a private copy of the approved program and trusted runtime.
Each needs access to its own user service manager and bubblewrap. Use
separate private key directories (0700). Keep key files outside the
project, agent storage, worker mounts and shared backups. Running both
as the agent user only tests the transport.

Before registration, run the following once per checker. Set `ROLE` to
`review` or `tests`, and `KEY` to an unused absolute filename.

```sh
bun apps/agent/src/super-agent/team-checker.ts init "$ROLE" "$KEY"
```

Record only the printed public key in that role's manifest entry.
Choose different public keys and socket paths. Use an absolute canonical
socket path up to 107 bytes in a checker-owned directory (0750) whose
group includes the agent. The checker creates a 0660 socket, so use
a separate group per role and verify the socket inherits that group.
Give the agent access to both groups and each checker only its own.
Restrict access to the agent
and checker, including write access to ancestor directories. Anyone
with socket access can submit candidates for evaluation.

Follow the registration procedure below. Independently verify the team
pin from `offline-team/base/project` against the approved setup. This is
the baseline identifier, distinct from the registration approval digest.
For each role, set `PROGRAM` to its checker-owned copy (0600, same bytes
as registered), then start the foreground service under that identity.

```sh
bun apps/agent/src/super-agent/team-checker.ts serve "$ROLE" "$KEY" "$SOCKET" "$TEAM_PIN" "$PROGRAM"
```

Wait for `ready`. The service refuses to replace an existing socket.
After approval the agent sends each endpoint the candidate text, role,
attempt ID, team pin, suite versions and binding digests. The checker
rebuilds the fixed export, runs its own isolated suite, and signs its
verdict with the snapshot digest. The agent verifies both signatures
before delivery and again on restart without contacting the checkers.
A missing, busy or mismatched checker prevents delivery. No local signing
fallback is available.

#### Interrupting a check

Deny a pending verification request to invalidate its ticket. Once
approved, the ticket is consumed. Pause or cancel the task to prevent
delivery while checks are running. Neither action can recall candidate
text already sent to a checker. A late response cannot complete the
interrupted attempt.

If a checker exits before replying, the task waits with
`verification_failed`. The report can show one verified pass alongside
an unverified role. A missing signature does not establish a failed test.
If the agent restarts during verification, the task waits with
`interrupted`. Paused, cancelled and interrupted attempts have no current
file report. A single archived signature cannot authorize delivery or
replace approval for another attempt.

#### Taking a checker offline

Drain checks before stopping a service with SIGTERM. A graceful close
cleans up the bound socket. Confirm the path is clear before restart.
To suspend new connections immediately, remove group access to that
role's socket directory (0700). This survives checker restarts. Existing
connections can still finish. Stop the checker and verify process exit
before treating it as offline. Removing a user from a group also requires
restarting processes that retain the old group membership.

For recovery, keep the original key and program. After an abrupt exit,
a stale socket can prevent startup. Only after confirming the old process
has exited and no supervisor can restart it, verify the registered path
is a socket owned by that checker in its protected directory. Remove only
that stale socket as the checker user. Never remove a live socket, replace
an unexpected file or rerun key initialization. Start the checker, verify
the socket owner, group and mode, and restore directory access (0750)
when authorized. Changing keys or endpoints requires fresh registration.
Existing local
registrations keep their original signatures and storage.

### Enable, stop and recover

With the intended agent stopped, inspect the exact files from the repository
root. Use a new registration filename and an existing dedicated agent home.

```sh
bun apps/agent/src/super-agent/team-operator.ts inspect "$AGENT_HOME" "$REGISTRATION" "$MANIFEST"
bun apps/agent/src/super-agent/team-operator.ts init "$AGENT_HOME" "$REGISTRATION" "$MANIFEST" "$REVIEWED_DIGEST"
```

Review the operator inputs and transfer policy before supplying the digest
from inspection. Initialization refuses a pre-existing registration or
offline-team directory. It creates the independent witness and any local signing keys,
plus an evidence database and baseline in `offline-team` under the agent home.
Startup reads the registered configuration. Editing the original manifest
has no effect. Set `TRINE_SUPER_TEAM` to the registration filename for this
agent only. Leave `TRINE_SUPER_PILOT` and `TRINE_SUPER_SUBSCRIPTIONS` unset. Combining modes or failing
validation disables the optional module and leaves ordinary sessions usable.
The workspace starts disabled. Enable it in machine settings. Its saved
setting survives restart. Use matching Web and agent builds.

Disable in Web, drain outstanding work and omit the variable to roll back.
Keep the entire plaintext offline-team directory including its epoch,
task store, checks and per-attempt exports. Protect the registration database
separately. No automatic pruning or key rotation is provided. A changed
checkout, driver, binary, provider or verification program, an expired
registration or a lost witness requires operator review. Reconcile any
pending work offline. Keep the old state intact and use a fresh dedicated
test identity for a new registration. Never reset a witness to recover work.

## Machine integration

Use the existing `AgentApp.create` dependency hook after acquiring the
agent instance lock. A trusted host supplies the project and state stores.
Keep each deployment in its own home. The agent connection callback checks
pairing keys, pairing time and the current agent connection generation.

```ts
const deps: AgentAppDeps = {
  createSuperAgent: connection =>
    developmentApi(config.home, connection, project, taskWitness),
};
```

The factory and its `DevelopmentProject` contract live in
`apps/agent/src/super-agent/engine-team.ts`. The integration test in
`engine-team.test.ts` exercises registration through delivery with temporary
storage and synthetic model outputs. Its in-memory keys and witnesses are
suitable only for tests.

- Provision independent durable witnesses for task state, read approvals
  and each paid-turn ledger. Create each slot once and reopen it by ID.
  Keep the evidence archive and private exports across restarts.
- Register one planner policy and three fixed roles. Each role needs a
  trusted observation of the approved directory, project, environment
  revision, actual account, engine version, process and history isolation,
  tool restrictions, descendant restrictions and expiry. The host must
  enforce these claims, protect binaries and mounts from replacement,
  and bind model and policy changes into its configuration fingerprint.
- Provide separate synchronous goal and artifact transfer policies. Review
  exactly which bytes may cross account boundaries. The policies receive
  hashes and sizes. They cannot sanitize data or grant tool access.
- A local engine uses its machine-owned command and read-only mounts in
  a fresh Linux namespace with no external network. Input is one UTF-8 JSON
  object containing `role`, `goal` and, for integration, `artifacts` with
  `implementation` and `samples`. The bounded reply is plain UTF-8. Both
  request and reply must fit 8192 UTF-16 code units. The process deadline
  is 45 seconds. Never mount credentials, ordinary histories, the private
  state directory or an unrestricted home.
- A metered route requires a total task ceiling, separate owner and meter
  keys, and a trusted adapter enforcing the input and output token limits.
  Use distinct Ed25519 public keys encoded as unpadded base64url. Opening
  or creating a ledger now rejects malformed or noncanonical keys before
  claiming its witness. Preserve the original keys and ledger for review
  if an older registration fails this check. Never reset the witness.
  The agent rechecks the running step and all three worker grants after
  authorization and immediately before dispatch, including local roles
  on a mixed team. Drift observed on return from authorization stops the
  call before an uncertain charge is recorded. If a change is detected
  after the intent is recorded, dispatch stops and the ledger retains
  the entry for reconciliation. This check relies on the
  host's account and isolation probe. It cannot authenticate a provider
  or enforce limits inside the provider's billing system.
  The host supplies a versioned tariff in integer microdollars per million
  tokens. The agent reserves the upper bound, rounds the combined charge
  upward once per call, and checks the signed settlement against the
  observed counts, version, result digest and authorized input. The operator
  can inspect signed usage and the original tariff via `Effects.inspect`.
  New metered workers sign a v2 approval including the complete tariff and
  require a v3 settlement with usage. Upgrade both signers together. Older
  ledger entries retain their original signature formats and lack enough
  information to recompute historical prices. Never infer an old tariff
  from the current registration.
- Before requesting a receipt the ledger records the observed output digest.
  Immediate and late receipts must match that digest when present. A late
  receipt updates the operator ledger only. The task keeps its reservation
  and does not resume, publish or retry. Missing evidence retains the
  reservation. Reject unsupported fees, cache tiers or subscriptions
  without a verifiable ceiling. No live price list is bundled.
- The integration host publishes the approved output to a fresh private
  export for the parent attempt. The public API accepts no file paths from
  the browser. The host must verify the mapping from output to export,
  avoid repository hooks and never merge or deploy. Keep output files
  out of ordinary sessions and protect the export root against symlinks.

## Revisions and approvals

The two preparation roles run in parallel. Integration waits for both.
A machine may register a complete input projection for a deterministic,
side-effect-free preparation. Include every source revision that affects the
result. Only that projected input is sent. The last successful output for
a task and role can be reused while its input and all three admission grants
match. Up to 128 entries are held in memory. Reuse skips that call and
reservation. The agent rechecks transfer policies, issues fresh worker IDs,
and always repeats integration and verification. Revocation, restart or
disablement prevents reuse. Avoid projections for mutable or privileged work.

The optional elevated operation is one machine-configured staging read.
A trusted adapter supplies the target, account label, version, change and
impact. Use non-secret labels. It must enforce the exact resource binding
at the point of access and independently sign the result digest. The
`stagingFile` adapter accepts one canonical machine-owned file of at most
64 KiB. It previews only metadata, checks the file descriptor against the
approved version before and after the read, and returns a signed SHA-256
digest. Use a protected parent directory and a non-secret display label.
The UI
shows the approved scope and candidate hash. It sends no raw credential,
command, tool arguments or private candidate bytes.

The agent offers tickets only after explicit capability negotiation. A click
requests a fresh, single-use challenge valid for five seconds on that device,
panel session and agent connection. The browser skips offline buffering,
sequence repair and timeout retry for both frames. Up to 32 pending tickets
are advertised in each open response. The original ticket lasts 60 seconds.
The first valid decision wins. A disconnect cannot recall a frame already
transmitted or a read already started. The relay provides no independent
browser socket liveness attestation. Recheck the result after a lost reply.

A new attempt requires a new approval. Unknown outcomes block retries.
A late receipt or operator review can preserve evidence without unblocking
the task. The live receipt is rechecked when constructing, accepting or
reading the delivery. A changed resource or inconsistent witness prevents
certification. Review the independent evidence before any manual recovery.

## Verification and delivery

`suiteChecks` binds each machine-owned Python program by SHA-256 to its
archive method version. Each runs in a separate isolated process against a
JSON snapshot of the before and after trees, without a writable checkout.
The program must exit successfully and return exactly one line, `pass` or
`fail`. Reject malformed output. Trusted programs must own the verdict
channel. Do not let candidate code supply a verdict or access signing keys.
Each independent signer must validate its request before signing. The file
report shows deterministic file assertions. A suite failure can veto delivery
even when every file assertion passes. Delivery requires both signatures
and the original candidate, resource and export bindings. It never merges.

Link the task from another topic to manage it without copying messages.
Archiving hides a topic from the active list and prevents new messages or
links there. It retains history and the task. Link unfinished work elsewhere
before archiving its last visible topic.

## Compatibility and checks

Development hosts require matching `local` or `metered` negotiation.
Use matching web and agent builds. Disable the feature, drain work and
retain state, evidence and independent witnesses before switching builds.
Older clients cannot open a development host. Older agents may not
understand archived-topic events or new failure reasons. Keep this state
separate from the text pilot. Never restore an old database over a newer
witness or reset a witness to make an older build accept the data.

Run `bun run typecheck`, `TRINE_TEST_CGROUP=1 bun test` and `bun run build`
on a Linux host with bubblewrap and a working user systemd manager. The
integration tests use temporary workspaces and fake providers. Provider
identity, permissions, real billing and production isolation require
independent qualification for each installation.

## Workspace registration

For local routes, use `identifyWorkspace` on the approved entries for one
role and a canonical working directory. Ambiguous matches require selection.
Review `fingerprint(inspectWorkspace(spec))` independently before granting
`trustedRoute` a short-lived isolation approval. Supply a machine-owned,
non-secret identity descriptor as profile. Only regular file mounts up to
16 MiB and an explicitly mounted executable are supported. The probe reads
local Git config without includes, loose branch refs or detached HEAD,
origin, author, signing key and linked checkout metadata. Unsupported
layouts fail closed. Protect these files against concurrent replacement.
The host still qualifies tool and descendant isolation and owns account
authentication. A matching file digest alone cannot prove either property.
A unique project display name in a draft suggests a visible binding.
Check the version before creating a task. Existing tasks retain their binding.

## Weekday briefing and manual control

A development host can supply `DevelopmentProject.briefing`. No sources are
installed by default. Provide two trusted read-only adapters returning a
version and up to 1024 characters of display text, and an isolated local
tool-free summarizer with no billable calls. Adapters must honor cancellation.
Use `api.signalBriefing` only after authenticating local calendar or todo
events. The five-minute event window accepts opaque identifiers, never a
remote instruction. Related pending events share one refresh.

Subscribe in the machine panel. A 30-second local check covers weekdays
at 09:00 Singapore time, recovering just the latest slot within 12 hours.
A lease fences late results. Failures preserve available data and retry
after one and two minutes. Pausing prevents new periods. Cancel an active
period separately to discard its result. A successful unchanged read is
silent. The panel shows the latest eight periods, with in-app status and
an option to reference a finished period in a new topic. The copy has
no planner authority. All paired devices can read this material. History
and deduplication keys remain in the machine database.

Pause and wait for the executor to exit before taking control. Only the
claiming device can return the task. Return leaves work stopped until
explicit retry, which rechecks the environment. This lock covers scheduler
commands for one task. It grants no shell access or file lock. Return
control before unpairing or downgrading. Review, correct or withdraw
project references using the topic filter. Scope stays within the original
topic and project version. Disable rules before removing the adapters.

## Planner catalog and local evaluation

A trusted development host can register one `DevelopmentProject.experiment`
for a single planning scenario. Ordinary sessions and the paid text pilot
do not enroll. No registration means no policy panel, trials or analytics.
Keep a separate development database per owner and registration. Enroll
before accepting work. Drain existing work before adding or removing a
registration. Tasks that lack the matching frozen policy cannot resume
under a new experiment. Retain the matching database, independent witnesses
and host configuration together when rolling back.

Use immutable, non-secret local aliases. Register one baseline and one
candidate of the same tier. Bind the provider, identity, engine and adapter
versions, context configuration, effort, permission boundary, evaluation
criteria and comparable input band into the machine scope. The host owns
compatibility checks for isolation, tool formats, approvals, interruption,
recovery and usage. Reject unknown capabilities. The host's lowRisk predicate
must enforce membership in that scenario and exclude production, external
writes, release and sole final review. It must not defer to model text.

Use a separate `ModelCatalog` per approved scope. Feed `publish` from existing
engine metadata or use `refresh` with a trusted local reader. Pass
`catalog.observe` to the experiment. The 24-hour cache supports explicit
refresh, a one-minute failure backoff and immediate revocation. Revoke before
switching identities. Feed only verified window evidence into the token
limits. Missing evidence, shrinking limits below the registered meter,
unresolved aliases and expired versions prevent use. The adapter must
supply a new registration for a changed version. Newly discovered entries
are visible to the host through `list()`. Only registered models appear
on devices. No catalog operation starts an engine or probes a paid account.

The panel starts balanced with recommendations only and analysis off.
The preset sets the maximum assembled UTF-8 bytes for new tasks. The planner
expands for required evidence and trims optional history. Model capacity,
compaction, the token meter, task caps and live permissions still apply.
A fixed selection wins over automatic choice within these limits. A missing
fixed model blocks execution. Changing the preset, promoting or rolling
back affects new tasks. A changed scope resets automatic consent.
Recheck permissions before returning to an earlier registration.

### Evidence and adoption

- Only enable automatic adoption for an independently authorized scope.
  In addition to device opt-in, the host must set `allowAutomatic`. A trial
  requires separate `trial` task and planner cost ceilings, an enforced
  planner cap and analysis. A stable hash assigns a 5% bucket of eligible
  new tasks. The actual proportion can vary. No duplicate shadow calls
  are made. Existing per-call approvals remain mandatory.
- A trusted local evaluator may submit explicit outcomes through
  `api.localPolicy.outcome`. Use only authorized comparable normal tasks.
  Supply total microdollars including retries and comparable latency in
  milliseconds. Skip missing observations. Confirm attribution to the
  planner independently. The store checks the current attempt and rejects
  duplicate task samples. Simulations, external rankings and unknown prices
  cannot serve as normal feedback.
- Each arm needs 30 or more independent results across the current and
  preceding UTC week buckets. The candidate's lower Wilson bound must
  exceed the baseline's upper bound with a conservative two-arm correction.
  Neither median charge nor latency may increase. This gate covers one
  predeclared comparison. Observational samples still have selection bias.
  No claim of statistical certainty across repeated looks is warranted.
- Three consecutive confirmed candidate failures after adoption trigger
  rollback and freeze. Only tasks assigned during the current adoption
  count towards this streak. Earlier feedback still informs comparisons.
  Upgrading adds a local link table without backfilling old assignments.
  Disabling analysis removes these links and resets the streak.
  Call `quarantine()` immediately on severe incidents.
  Quarantine blocks that candidate even on previously pinned tasks.
  Rollback leaves tasks waiting if baseline evidence has expired.
- Analysis records daily call counts, byte totals, tier, reason and expansions.
  Short-lived random links join local outcomes to elected tasks. Pruning
  on open and collection keeps at most two week buckets of samples and
  90 daily buckets. Only aggregates reach paired devices. Disable to stop
  collection and unlink tasks. Clear to also erase samples and counts.
  Operational decisions, existing choices, quotas and audit history remain.
  The seven-day expansion hint never raises a limit.

### Offline comparison

The deterministic four-case fixture in `model-policy.test.ts` compares the
same explanation, implementation, architecture and escalation inputs.
Times are simulated milliseconds to a usable answer or plan, including
an escalation. A blocked request has no first response. Passing here means
returning the expected answer or structured proposal in the fixture.

| Choice | Calls | Escalations per four requests | Input bytes | Simulated response times | False completions | Interventions | Passed |
| --- | ---: | ---: | ---: | --- | ---: | ---: | ---: |
| Fixed fast | 2 | 0 | 163 | 10, blocked, blocked, 10 | 0 | 3 | 1/4 |
| Fixed deep | 4 | 0 | 320 | 40, 40, 40, 40 | 0 | 0 | 4/4 |
| Automatic | 5 | 1 | 428 | 10, 20, 40, 50 | 0 | 0 | 4/4 |

These results test routing and refusal to downgrade. They provide no
evidence of real provider quality, latency, prices or savings.

## Release and rollback checks

For an ordinary update, inventory all three registration variables before stopping
the agent. Preserve the existing home, device identities, cursors, preferences
and any intentional text pilot. An unregistered agent needs no registration variables.
An existing pilot can incur charges when used. Keep it out of offline tests.
Register only one mode. Keep each mode’s state and witness separate.

After a quiet stop, retain a consistent protected backup of each store and
its sidecars, including approval records, exports and ledgers. Keep independent
witnesses under separate custody. Record high-water marks. On startup check
relay health, reconnection, cursor progression, ordinary session settings and
the expected machine capabilities. Stop on a registration error, unexpected
capability, lost history, cursor regression or failed continuity check.

Treat team activation as a separate operation under Offline CLI registration.
A failed worker inspection invalidates its grant. The agent checks peer grants
too. Restoring an account alone cannot renew a failed grant. Review the host
and explicitly readmit affected workers before starting a new attempt.

For code rollback, disable the team while connected, drain, stop and remove
its registration variable. Return to compatible binaries with the latest
state. Leave unsupported stores closed. Verify the same health checks and
reconcile interrupted attempts, pending charges and approvals before resuming.
Never rewind cursors, replay old tickets or restore witnesses alongside a
snapshot to bypass a continuity failure.
