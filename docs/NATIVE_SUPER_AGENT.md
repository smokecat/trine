# Native Super Agent

A machine owner can add **原生主控** to Super Agent. The controller gets
the complete request and decides whether to answer, ask, inspect a project,
register work, delegate or review a result. Trine checks each operation and
returns a receipt. Read the receipts and task checks when verifying work.
A reply, a registered task, a running worker and a passed check have
different meanings.

## Before enabling

- Review **all current and future pairings**. Any paired device with access
  to this workspace can see native history and project records, use the
  configured engines and resources, answer questions, approve actions and
  stop a turn. A second device is optional. This is a single-owner feature.
- Start with the local message workspace or an existing **automatic**
  [subscription workspace](SUPER_AGENT_SUBSCRIPTIONS.md). The single-device
  pilot, manual subscription workflow and offline development team are
  incompatible with this extra grant. Keep their existing registration
  rules. Upgrading alone grants no new execution authority.
- Choose [CLI login reuse or dedicated profiles](NATIVE_ENGINES.md) and verify their
  identities, pricing, trusted CLI versions and effective permissions.
  A restricted controller uses an isolated profile and working directory.
  A full-access controller runs as the service account itself, with its
  ordinary login, rules, skills and MCP servers. See
  [Full access runs as the service account](NATIVE_ENGINES.md#full-access-runs-as-the-service-account).
- Choose the narrowest useful roots. Keep credentials, private state,
  unrelated source, agent homes, the grant file and operator configuration
  outside them. A user who can write an authorized tree may influence
  every model reading it. File filters cannot identify all secrets.
  Roots and SSH aliases limit Trine's own reader tools. They do not limit
  a full-access engine, which reads the machine directly.

## Machine registration

Set `TRINE_SUPER_NATIVE` to the **absolute path** of a regular private JSON
file owned by the agent user, mode 0600, at most 64 KiB. Keep its parent
private. A symlink at the file is rejected.

## Long conversations with a version 2 grant

Use a **new** grant for automatic selection and project handoff. A version 1
grant keeps the manual interface, restricted native tools and switch review.
An older agent rejects version 2. A client without the `nativeChat` capability
uses manual requests with restricted native tools even on a v2 machine.
An upgrade does not change ordinary session defaults or import the original
workspace into model context.

```json
{
  "version": 2,
  "pairedAccess": true,
  "engines": [
    { "engine": "codex", "model": "default" },
    { "engine": "claude", "model": "default" }
  ],
  "routes": {
    "fast": { "engine": "claude", "model": "sonnet", "effort": "low" },
    "deep": { "engine": "codex", "model": "default", "effort": "high" }
  },
  "parallel": true
}
```

**Version 2 defaults to full native engine access and autonomous Trine
requests.** Review all pairings before registration. The CLI can run commands
as the service user, reach external services, change files outside registered
roots and read other projects or credentials. It can act before Trine receives
a reply. Project boundaries filter the context Trine supplies. They provide
no filesystem or network isolation. To cap native access set
`"engineAccess":"restricted"`. To start the composer at read-only and restore
the default Trine confirmations set `"autonomous":false`. Read-only, confirm
and Trine-only autonomous selections all restrict native tools. Trine
confirmation rules apply to Trine operations in every mode. They cannot
intercept the equivalent operation in a full-access shell. Use a dedicated OS
account. A separate profile can require a separate login.

A full-access turn works in the bound project's local directory. A turn
without one gets its own directory per task group under
`~/.local/share/trine-super/workspace`. Set the optional `"workdir"` key to
an absolute path to put these directories elsewhere. Keep it outside the
agent home and outside any repository whose rule files should not apply.
With full access and no `roots` or `ssh` entries, the empty reader tools
(`workspace_list`, `workspace_read`, `ssh_read`) are not offered and
`source_read` appears only for a project with a registered feed. The
controller is told to use its native tools for files, commands and SSH,
and Trine tools for projects, memory, workers, long tasks and questions.
Confirmation rules can still name a hidden reader.

The new chat opens with automatic routing. A manual choice wins. In Auto a
leading instruction such as `用 Codex` or `use Claude` pins that engine.
Otherwise a local length and keyword heuristic classifies the request as
`fast`, `standard` or `deep`. Requests about another machine or environment
(SSH, a remote host, a workspace, a server, a deployment, logs or a
database) count as `standard`. Optional matching `routes` entries override
the defaults. Fast work prefers Gemini, standard work Claude and deep work
Codex. Known unavailable or exhausted choices are skipped before dispatch.
Explicit choices fail closed. The configured model and effort win, with
Sonnet or Opus for the Claude default and low, medium or high effort for
Claude and Codex when unspecified. Gemini follows the registered model
and thought settings. Review the chosen route in the chat. An unsupported
setting can block the request. No submitted prompt is retried on a different
provider automatically.

In one topic, name a project or one of its aliases. Trine matches normalized
names and prefers the complete label when one name contains another.
Use the name alone, a switch such as `回到红豆`, or a project reference
such as `小米项目：检查进度` or `帮我查一下小米最近的进展`. Latin names
can touch Chinese text in a reference such as `mi项目的进度`. In Chinese
requests, short Latin abbreviations and hyphenated labels need a clear
reference or a report query such as `EU 合成商机`. The alias `mi-pro` matches
`mi-pro项目的进度` and stays unbound in `我买了 mi-pro 手机`. With aliases `小米` and `mi`,
`小米粥怎么煮`, `我买了mi手机`, `mi 手机怎么清除用户数据？` and
`解释 mi-band 的用法` stay unbound. A leading engine instruction is excluded
from project matching. A complete request to locate a registered project's
workspace also selects it, such as `找到xiami的工作空间` or
`你能连接到mbp-00上，找到xiami的工作空间么`. The name must sit between a
look-up verb and a workspace noun that ends the request.
`找到xiami的工作空间里最大的文件` stays unbound.
If a project also has the alias `Codex`, use `请用 Codex，查看 Codex 项目的进度`
to select both. Shared aliases and requests naming several projects, such as
`小米和青松的进度` or `小米项目和青松项目进度分别如何`, require a choice
before a model call. This includes comparisons such as `foo-mi项目和青松项目的进度`
when only one name is registered. A follow-up such as
`刚才的数据来自哪里`, `该项目还有哪些风险` or `请用 Codex，只读核对一下刚才的口径`
can retain the latest submission's project in the same topic and grant.
The router checks explicit names first. It recognizes common references
after an engine directive, polite request or read-only qualifier. Short
continuations such as `那上月呢` and `同比` can inherit the project.
Asking for a definition with `请解释同比` starts unbound. A sentence opener
such as `这个` in `请解释这个 HTTP 状态码` is insufficient. A phrase
like `上次任务的英文怎么说` also starts unbound. The
qualifier alone selects neither a project nor an access mode. Set **本次权限**
to **只读** for enforced read-only access. Unmatched requests start unbound.
Expand **项目** to override automatic matching or choose **不绑定项目**.
Ordinary chat needs no registered task, project or repository.
Ask the controller to create a project with optional `aliases`
and `sources` even without a repository. Each source has a `name`, a
non-secret `identity` label and a `description` of the metric or feed.
These labels cannot sign in to a service. Never store tokens in them.
For a live read, bind an existing project's UUID, name and identity to a
machine-approved local or SSH export in the grant. For example, add these
fields and arrange for the export to be refreshed by its owner.

```json
{
  "roots": { "reports": "/example/reports" },
  "feeds": [{
    "projectId": "b58d69ce-22b1-4b2e-b94e-2d8bb048df83",
    "name": "monthly-active",
    "identity": "sample-reader",
    "location": { "kind": "local", "alias": "reports", "path": "active.json" }
  }]
}
```

`source_read` rereads a page and reports the retrieval time, source identity
and page digest. It honours remote confirmation rules and any read or
workspace reader confirmations. Check the export's own timestamp and
provenance. A read cannot prove that the upstream dataset was updated.
The model can also use approved tools directly under full access.

### Binding a project to a directory of this machine

Under a full-access grant a project can point at an existing directory
without a `roots` entry. In a full-access request, ask the controller to
bind the project to the path. It records
`{"kind":"local","alias":"host.local","path":"<absolute path without the leading slash>"}`.
`host.local` is reserved and cannot be a `roots` key. The shape is the
existing workspace reference, so an older client still reads the project
and shows the alias and path as text. The updated client shows **本机路径**.

Trine accepts a real, existing directory and records its device and inode.
It refuses the account's home directory itself and anything above it, the
agent home in either direction, a directory containing the grant file,
`/proc`, `/sys`, `/dev`, symlinks, and any path through a protected name
such as `.ssh`, `.gnupg`, `.aws`, `.git`, `.docker`, `.kube`, `.trine`,
`.margin`, `.codex`, `.gemini`, `.claude` or an `.env` file. A managed
worktree below `.claude/worktrees/` or `.codex/worktrees/` is allowed.
These checks decide what Trine will record and start in. They are not a
sandbox for a full-access engine.

A request whose **本次权限** is narrower than full access cannot create or
move such a binding, and cannot start a long task on it. It can still edit
the project's other fields. If the machine grant is later set to
`restricted`, projects bound this way have no usable directory until the
grant allows full access again or the project is rebound to a `roots`
alias. If the directory is replaced or removed, full-access turns and long
tasks for that project stop with an error and never run somewhere else.
Trine's reader tools do not serve `host.local`.

The owner sees a topic-wide timeline across projects. Each chat request
uses a fresh private native thread and reuses it within the tool loop.
When the running prompt and response estimate exceeds 64,000 characters,
the next step can start a fresh thread with bounded excerpts. Trine draws
up to 12 recent turns and four keyword matches from the original ledger,
within 12,000 serialized UTF-16 units. The controller can use
`history_search` to recover a specific earlier exchange. This extractive
compression costs no additional model call. A selected provider can
receive prior user messages, clarification answers, model replies and
current project notes from other engines. Raw tool receipts and approvals
are excluded from that handoff. Automatic recall requires matching topic,
project revision, permission mode and a machine grant with the same
authority (see [Changing a grant](#changing-a-grant)). Previous manual
threads are excluded. The same scope and history confirmation checks
apply to prior tool names and outcomes in chat. Switching from full access
to read-only can keep the project and its current authorized notes while
excluding the earlier request, answer and action history. Project notes are shared across topics and can be
withdrawn. Read-confirmation rules disable corresponding automatic context.
Edits to the project binding end the current request. Review the new identity
before continuing. File grants remain machine-wide.

## Background work in version 2

Each new chat request starts a separate group for tracking and recovery.
This does not register a project task. Up to five can be active
in one topic, including groups that are winding down. Send a new request
to start independent work. To change work already underway, open **任务组**
and select its title, project and short ID. Details show the current run,
version, engine, permissions, calls, job results and pending decisions.
The timeline shows a short progress excerpt alongside the conversation.
Use **查看与操作** on a current approval, running group or worker-backed
reply to open that group's controls. Expand **执行记录** for original
evidence, **长时任务** for recovery links and **对话与任务详情** for
past groups when none are active. The task center opens on demand.
Older groups are available through **更早任务组**. The newest submission
determines the current project display even if another group replies later.
While an older detail is open, each topic refresh also checks that group
by ID. Another topic can change the same project without changing this
topic's revision or the project title. Controls wait for a current result
and drafts survive a failed refresh. The next automatic refresh waits
1.5 seconds after the page and any open older detail finish loading
(4 seconds when nothing is running or draining). Failed reads keep controls
locked until a successful refresh. Each read has a separate client timeout
of 10 seconds by default. Returning to the tab locks group controls until
the panel rechecks the page and any open older detail. Repeated returns
during a read or submission queue one refresh after it settles. To refresh
manually, close the detail sheet, select **刷新主控** and reopen the group.
This can supersede a pending read.

With `parallel:true`, the new composer initially selects available worker
engines. Review the list before sending. Each attempt supports up to eight
independent assignments in total. An assignment can specify a permitted
engine, model and effort or use Auto. The controller supplies each
assignment's text. A worker receives no other thread, Trine tools or
authority to approve work. It inherits the effective native permission
unless the controller narrows it to `restricted`. Analysis and review
roles are instructions. Any full-access worker can still write. Avoid
overlapping writes to shared resources.

Worker reports are recorded separately. They wake the controller as they
arrive, with up to 3,200 characters per report. The last available call
waits for all pending reports. A provisional response cannot close a group
while a worker is still running. Each wakeup costs another model call.
The controller and workers share the attempt's time, token and call limits.
Parallel groups, new attempts and independent Codex tasks have separate
budgets. Stop before changing registration or signing out.

| Action | Behavior |
| --- | --- |
| 追加指令 | Adds a versioned correction. A proposal made before the correction must be reconsidered before dispatch. Running workers can finish under earlier instructions. Their reports are marked for review against the correction. |
| 暂停 / 取消任务 | Interrupts only the selected group, including its workers. A cancelled group cannot be resumed. Independent Codex tasks have their own controls. |
| 核对在途操作 | Restricted groups only. After in-flight callbacks exit, check the actual files and external services. Acknowledge the uncertainty only after reconciling effects. This action starts no work and provides no automatic rollback. A full-access group is never held for it. |
| 继续 / 替换任务 | Starts a new attempt for a paused or blocked group using the same project, grant authority, model and permissions. Replacement supersedes the old request and corrections. |
| 要求返工 | Starts another attempt using the original request, specific previous answer when recall is allowed, and the correction. Any prior manual mark applies only to the old attempt. |
| 确认已核验 | Records the user's check of the selected completed reply. This does not run tests, independently prove a worker's claims, or accept a Codex long task. |

Decisions bind to a live ticket. Controls target an exact group and attempt
and carry a command ID. A restart blocks running groups, retires approval
tickets and leaves outstanding workers with an unknown result. Loss of the
authorizing connection or pairing also interrupts work. Late results cannot
deliver after interruption. Check receipt status from the submitting device.
Trine keeps the operation namespace across attempts. Identical writes and
delegations with missing receipts remain blocked even after manual review.

A full-access group runs as the owner on the owner's machine, so Trine does
not ask for an acknowledgement before it continues. After a pause, an
engine error or a restart, **继续**, **替换任务** and **取消任务** are available
as soon as the group has stopped. This also releases a full-access group
that an earlier version left at **需核对**. The next attempt's prompt states
what the stopped one may have left behind: native tools that had started,
workers whose result is unknown and Trine calls without a receipt. The
controller is told to inspect the actual state first. Nothing is rolled
back and nothing proves the inspection happened, so check the result.

- A correction that arrives while a full-access controller is using native
  tools no longer stops the group. The stale reply or proposal is dropped
  and a fresh thread continues with the correction and the same warning.
- A full-access worker that fails or is lost is reported to the controller
  with status unknown and a note that it may have written. Other workers
  and the group keep running. A restricted worker failure is reported as
  failed, as before.

Recovery requires a grant with the same authority and a verifiable matching
project revision for bound groups. Checks continue after a model session binds.
An outdated project edit is rejected before approval or dispatch. A
completed edit can still be verified, but rework cannot reuse its previous
project revision. Review the updated project and send a new request.
If the grant returned to its original value
but the latest request used a different grant, review the latest actions
and explicitly confirm the switch when sending a new request. Then check
the original group again. A new request has separate operation records.
Only agents advertising `nativeReworkNotice` distinguish a rework restriction
from a model reply beginning with the same words. With an older agent,
the browser leaves rework available for answered groups. Older clients may
also offer unavailable actions. The agent checks each request independently
of the displayed summary.
Different arguments, a new group or independent native shell commands can
still cause duplicate effects. A process outside Trine may outlive a stop.

## Changing a grant

The agent compares grants by authority, not by file content. Under a
version 2 grant with full engine access the authority is the access level,
`autonomous`, the `confirm` list and `cliAccounts`. Changing `roots`,
`ssh`, `feeds`, `routes`, `workdir`, `engines`, `parallel`, `longTasks`
or the call, token and time limits keeps it. History recall, stopped
groups, the composer's permission choice and automatic project
inheritance then carry over without a switch confirmation. The new values
still apply to what a request may do from then on. Changing the access
level, `autonomous`, `confirm` or an account fingerprint is a different
authority and requires the review described above.

This applies only to requests that ran with full engine access. A request
sent with restricted engine access on the same machine depends on `roots`
and `ssh`, so it stays tied to the exact grant file. A version 1 or
restricted grant is compared in full, as before.

A grant is stored as a hash. The agent can match an earlier grant only
if this or a later version loaded that exact file at least once. When
upgrading from 0.37 or earlier, change the grant in two steps.

1. Install the new version and restart with the **unchanged** grant file.
   Open the native panel once and confirm the topics look as before.
2. Drain work, edit the grant and restart again.

Skipping the first step is safe. The old groups then show the grant as
changed and need the usual review and switch confirmation.

## Version 1 registration and manual requests

The smallest example uses the
Codex profile, no workspace directories and no workers.

```json
{
  "version": 1,
  "pairedAccess": true,
  "engines": [{ "engine": "codex", "model": "default" }]
}
```

To reuse already registered CLI logins in an automatic subscription
workspace and minimize prompts, use a grant like this one.

```json
{
  "version": 1,
  "pairedAccess": true,
  "cliAccounts": "subscriptions",
  "autonomous": true,
  "parallel": true,
  "engines": [
    { "engine": "codex", "model": "default" },
    { "engine": "claude", "model": "default" },
    { "engine": "gemini", "model": "default" }
  ]
}
```

This authorizes all pairings to use those accounts. For a local message
workspace, the [grant helper](NATIVE_ENGINES.md#reuse-a-local-cli-login)
generates **version 2**. To retain manual operation set `version` to 1
and remove `engineAccess` before installation.
Neither option requires a second login when the CLI has a supported,
current file. Omitting `cliAccounts` retains dedicated accounts.

The following example shows explicit confirmation rules. Replace the synthetic roots,
SSH alias and model defaults with values verified on the target machine.
Only include engines and transfers the owner has approved.

```json
{
  "version": 1,
  "pairedAccess": true,
  "engines": [
    { "engine": "codex", "model": "default" },
    { "engine": "claude", "model": "default" },
    { "engine": "gemini", "model": "default" }
  ],
  "roots": { "examples": "/example/projects" },
  "ssh": { "lab": "/example/repositories" },
  "confirm": ["write", "remote", "delegate", "workspace_read"],
  "parallel": true,
  "callLimit": 60,
  "tokenBudget": 300000,
  "maxMinutes": 30
}
```

1. `TRINE_ENGINES` controls engine availability. Each grant entry enables
   one engine with a default model and optional `effort`. The first is
   the initial selection. Paired users may change model and effort within
   that engine. Use provider policy for stricter model limits. Unsupported
   settings can block a turn. There is no automatic provider fallback.
2. Machine `confirm` rules apply even to autonomous requests. With
   `autonomous: true`, new composers preselect autonomous execution and
   the default confirmation list is empty. This allows unattended writes,
   SSH reads and delegation within separately granted capabilities.
   Without it, the defaults remain read-only in the composer and approval
   for `write`, `remote` and `delegate` on the machine. An explicit
   list **replaces** these defaults. An empty list permits automatic
   operations under the other grants. Add `read` or specific tool names
   where necessary. `long_accept` always requires human confirmation.
3. With `parallel: true`, the sender can select worker engines.
   `collaborate` can send up to eight text assignments per batch, each
   in a fresh session at the machine defaults. Analysis and independent
   review receive the controller's chosen prompt, which may include
   project material. Their text returns to the controller provider.
   Workers have no Trine tools. Independent review cannot certify a task.
4. For ongoing execution, separately review and add the
   [longTasks grant](NATIVE_DELEGATION.md). This can use the **ordinary
   Codex login** and write a local workspace even after the browser closes.
   It has separate permissions, limits and verification. Omitting it
   disables dispatch through this controller.
5. Per-request defaults are 60 model calls (1–500), 300,000 observed
   tokens (1–100,000,000) and 30 minutes (1–1,440). Workers share these
   limits. A turn or parallel batch can overshoot. Missing usage, cancelled
   calls, cached context, independent long tasks and provider-side retries
   can make total usage higher. Unknown quota or price means unverified.
   Use provider-side spending controls for billing limits.

The agent reads the registration at startup. A missing, invalid or
incompatible registration leaves the native panel unavailable. Changes
to its bytes invalidate the live grant while they differ. For a planned
change, drain work, replace the file and start the agent under the new
configuration during an authorized maintenance window.

## Using a manual topic on desktop or phone

When the machine advertises the native controller, Super Agent opens
**原生主控** by default. Open or create a topic and check the project, model,
permission and any workers. Local message workspaces retain **原工作台**.
The updated web client hides the subscription composer and mode switch on
machines with both capabilities. Existing topics, task controls, automation
and the underlying subscription registration remain in place. Older clients
and subscription-only machines retain their existing behavior. The controller
does not import previous messages automatically. **复制原工作台草稿**
copies a draft into an empty native composer for review. It leaves the
original intact and sends nothing. Drafts are local to the open client.

| Request permission | Effect |
| --- | --- |
| 只读 | Allows local and SSH reads subject to machine rules. Blocks project writes, collaboration and long-task changes. Requests and receipts are still recorded. |
| 写入、SSH 与委派前确认 | Adds a confirmation before each write, remote read or delegation. |
| 授权范围内自主执行 | Uses the machine rules without additional per-request prompts. |

Older clients ignore the optional `nativeAuto` machine capability and
keep the read-only default. Restored drafts and changed grants start
read-only. Choose workers explicitly before sharing prompts with them.
Use the controls for mandatory boundaries. The model receives prose
instructions and can ask follow-up questions. Natural language alone is
not an enforceable permission policy. A live approval covers one displayed
operation. Review its complete arguments, scope and disclosure. The first
valid device answer wins. Tickets expire after at most five minutes.
If a tool preview appears, disappears or changes while the ticket is open,
the agent stops before dispatch and reports the scope change.
Within one live run and task version, repeating a denied call ID with
the same action, arguments, project scope, rules and preview returns a
negative receipt without another prompt, even after a different action or
preview intervenes. A refusal never authorizes an operation. Restarting or
resuming a run does not carry these in-memory decisions forward.

After a refusal, a new call ID can request a fresh decision. Once a write
or delegation has been dispatched, changing the call ID cannot repeat the
same operation within its original request and recovery attempts. The
ledger replays a recorded success or failure and blocks resubmission if
the outcome is unknown. Check the destination before requesting further work.

The composer shows the selection for the next submission. Run details
show the recorded configuration for that attempt. Neither confirms the
operating system permissions of a running process. Expired tickets lose
their controls locally and the agent checks validity again on receipt.

- **Projects.** Select an existing project or start unbound and describe
  the new project. `project_create` binds the run and retires the unbound
  engine thread. Later unbound messages start a fresh thread, including
  after a restart. The recorded events remain available. `project_get` and
  `project_edit` read and revise the project, repository and workspace.
  `task_create` returns a durable ID. `task_get` and `task_edit` use the
  project record. Edit a task in its originating topic. A task marked done
  still needs actual checks for any delegated work.
- **Memory.** `memory_save` and `memory_search` handle sources, decisions,
  to-dos, evidence and notes. Task names and same-kind note titles deduplicate
  within a project. Inspect existing records before editing by revision.
  **项目资料** lists tasks and searches notes without calling a model.
  Check source and version warnings before trusting old conclusions.
- **Exploration.** `workspace_list` lists allowed aliases.
  `workspace_read` and `ssh_read` accept relative paths within them.
  The grant covers the tree across projects. A project selection scopes
  history and memory, not file permissions. No per-file registration is
  required. Keep project roots separate where data boundaries matter.
- **Recovery.** Stop the controller to interrupt a turn. Inspect the
  event log and **核对进度与恢复操作** for separate long-task controls.
  On a dropped reply, the originating device checks the original command
  ID without resending it. Review the run ID, project and tool receipts.
  Drafts retain their controller and recovery target across navigation.
  A newer request can supersede that target. The UI then requires a
  deliberate new request and resets permission to read-only.
  An interrupted controller can be continued explicitly with the existing
  operation record. If an
  effect is unknown, check the destination before taking another action.
  Changing arguments or starting a fresh request can create new work.
- **Switching.** Each topic has one active writer and separate project
  threads. A model, effort, worker list or grant change requires review.
  A switch starts a new native session. Manual recovery can include requests,
  answers and receipts from the selected interrupted run only. Switching
  models or workers limits this handoff to action names and outcomes.
  A different grant, access level or project revision suppresses both forms
  of recall and session reuse. This also applies to older project runs
  without a recorded revision when the current revision is known.
  Operation records still protect against repeating an uncertain write.
  The new controller may still query the project and authorized roots.

## Workspace requirements

Use canonical absolute directories and trusted Unix hosts with Python 3
support for descriptor-relative file operations. Local roots are pinned
at startup. A replaced or offline directory needs inspection. Configure
SSH aliases, noninteractive authentication and known host keys in advance.
Review SSH configuration, including proxy commands. Use a dedicated
read-only account. A remote host controls its own responses and files.

The SSH transport disables forwarding, interactive login and host-key
updates, checks the host key and runs a fixed Python reader. The model
supplies data, never a shell command. Reads return up to 40 directory
entries or 8 KiB of UTF-8 per page. Protected names, traversal, symlinks,
multiply linked files and special files are excluded or rejected. No
remote task execution is granted. Treat listings, documents, receipts and
model reviews as untrusted. A model can still be misled into proposing
a new operation. Require confirmation before sensitive reads and actions.

## Storage, verification and rollback

The new client and agent negotiate the optional `nativeController`
capability in machine information. Earlier agents omit it. Older clients
continue to use the original workspace. The relay forwards the existing
encrypted envelopes without a database migration or access to their
contents. New machine messages use `super.native.request` and
`super.native.response`. Repeated views can exchange a digest while the
snapshot is unchanged.

The encrypted machine protocol uses the current workspace open token,
pairing generation, store epoch, revision and expiring commands. Device
controls require a live connection. Lost authorization aborts the owning
turn. A restart invalidates pending decisions and blocks unfinished runs
for reconciliation. Never retry an unknown external write blindly.

Protect `super-native` inside the agent home. The private SQLite ledger
is scoped by machine and workspace epoch. It stores plaintext requests,
questions, decisions, operation details, results, usage, session bindings,
project records and task links. The current ledger additionally stores
group attempts, worker reports, user corrections and command authors.
Opening it replaces the old per-topic writer index. It also adds a table
that maps each loaded grant to its authority. Before a downgrade
drain all groups and disable the v2 registration. Older agents cannot
manage these groups.

`super-native/internal-sessions.jsonl` (mode 0600) lists the native thread
of every controller and worker. On start the agent also adds the threads
recorded in every ledger in that directory. The ordinary session list,
session lookups, history, file access, renaming, deletion and task
commands of this agent treat a listed thread as nonexistent, whether or
not the native controller is still enabled. Long tasks started with
`long_start` stay visible because the owner follows them there. The file
only grows. Removing a line makes that thread an ordinary session again.
The index hides threads in this Trine instance only. A full-access thread
is stored in the account's ordinary CLI history, where `codex resume`,
`claude --resume`, `agy` and other tools reading those directories still
show it. An agent from before this version does not read the index, so
after a downgrade those threads appear in its session list. Move the
listed transcripts away first if that matters.

Engine profiles can contain credentials
and native history. Pairing encryption protects the relay path. Providers
receive submitted prompts and selected tool results under their own
retention rules. Revocation cannot recall data already sent.

Before rollout, test in an isolated home with synthetic data, including a
second paired client, a rejected approval, an interrupted run and an
unavailable engine. Check permissions, task receipts and costs. Verify any
real model, browser, mobile and SSH configurations separately under explicit
authorization. Keep the previous binaries and configuration available.

For rollback, pause or finish outstanding long tasks, stop native turns,
and reconcile ambiguous receipts. With writers stopped, back up the
complete agent home, registration, ledgers and continuity markers together.
Remove `TRINE_SUPER_NATIVE` from startup and return to the original
workspace. Older clients can continue using the original controls. Keep
the native ledger and profiles for recovery. Never restore stale pairing
keys, replay cursors or task state over newer records. If the ledger
cannot record a stop, resolve the storage fault before restarting and
reconcile blocked runs against actual task evidence.
