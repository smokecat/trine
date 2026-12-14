# Super Agent development teams

This branch provides an opt-in agent integration for a fixed development task.
It has no default project, engine, account, command, receipt signer or tariff.
The standard agent entry point and the separate text pilot retain their
existing behavior. An upgrade creates no tasks or provider requests.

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
  The host supplies a versioned tariff in integer microdollars per million
  tokens. The agent reserves the upper bound, rounds the combined charge
  upward once per call, and checks the signed settlement against the
  observed counts, version, result digest and authorized input. The operator
  can inspect signed usage via `Effects.inspect`. Missing evidence retains
  the reservation. Reject unsupported fees, cache tiers or subscriptions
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
