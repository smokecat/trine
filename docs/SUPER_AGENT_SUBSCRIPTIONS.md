# Subscription text collaboration

This opt-in integration lets authorized paired devices submit text tasks under a
registered dispatch policy. Linux operators can opt into the native subscription host or supply a custom `SubscriptionHost`. Setting an environment
variable alone cannot send a request. The ordinary agent, offline team and
single-provider text pilot do not acquire subscription access on upgrade.

An automatic workspace can separately enable the [native controller](NATIVE_SUPER_AGENT.md)
with `TRINE_SUPER_NATIVE`. Its private engine profiles, project ledger,
resource grants and costs are independent of this subscription integration.
The original workspace remains available. Manual approvals in this guide
do not authorize native dispatch.

## Sharing access

The unregistered CLI opens a message-only workspace for all current pairings.
It stores plaintext messages under `super-notes` with a separate
`super-notes.epoch` marker in the agent home. Keep them together in backups.
It cannot call a model, start a briefing or read project files. Selecting
a registration switches stores. Removing that startup setting returns to
local messages without exposing registered history. A broken or conflicting
registration disables the module.

A fresh automatic subscription workspace starts enabled. Saved settings
survive upgrades, including an explicit shutdown. **Review existing pairings
before upgrading.** Every paired client can open machine settings, change
the shared switch and, when enabled, see previous topics, messages and task
results and send new tasks using the registered subscriptions. This includes
existing pairings without an extra grant. History can contain pasted
material, briefing excerpts and delivered patches. Sending may incur charges.

Manual approvals, paid pilots and offline teams retain their previous
defaults and access rules. Use machine settings to disable a workspace
for all its authorized devices. This keeps history and requests cancellation.
A request already sent may still incur charges.

**All existing and future pairings have the same full access in automatic mode.**
This includes configured local resources, project documents and memory,
briefings, automation and registered source actions. Source transfer still
requires an explicit request. Revoke a pairing to stop its access. Revocation
cannot erase received data. Pairing again creates a fresh identity with full
access. Old tokens, pending work and replay permissions do not transfer.

The operator commands `grant` and `ungrant` are retired. Legacy rows remain
for existing watch approvals and compatibility with older agents on rollback.
Review pairings again before downgrading. Never roll back the data files.
The relay requires no migration.

## Local handoffs and project documents

Automatic registrations expose **项目管理 · 本机接续与项目空间** in the composer for devices with full access.
Choose a space to browse its documents, or create one by saving its first
README. In **主 Agent**, send the whole request in your own words. The planner
can resolve retries from eligible recent user messages. If the name is
missing or ambiguous it should ask. The host creates a shared README v1
only if the space has no documents. Retries preserve existing documents.
The receipt is independent of any subsequent analysis. Check the project
panel after an interrupted turn. Creation does not register a repository.
Manual creation in the panel still uses no model. Chat requests now consume
subscription quota and include attachments and follow-up instructions.
Single-message mode bypasses the planner. Upgrade both peers together.
Old clients may still intercept some phrases and old agents lack this tool.

Assistant replies
render as restricted Markdown in the timeline and task details. Images
are suppressed and only HTTPS links are enabled.
The document editor works without a Git project. Enter a project and a
document separated by a slash, for example `sales/plan`. Open the latest
version, edit it or load an answer from this topic, then explicitly save.
Devices with full access can read and update these documents.
The operator database retains each version in plaintext. A stale save
cannot overwrite a newer one. Copy unsaved changes before reloading or
leaving the topic. After a disconnect, check the saved version before
trying again. Reopen the panel to refresh the first 256 document names.
Other documents remain accessible by exact name.

### Authorize remote excerpts

No remote reads are enabled by default. To enable read-only analysis, add
an optional `remotes` array to the same `TRINE_SUPER_RESOURCES` object
described below and restart. Each entry binds an exact SSH host alias and
space to one canonical absolute root and one to eight relative filenames.
For example, use this entry only with a trusted test machine and public data.

```json
{"host":"lab","space":"demo","root":"/srv/demo","files":["README.md","TODO.md"],"shareWithPlanner":true}
```

The first matching entry applies. Removing the entry and restarting revokes
future reads. The agent needs noninteractive SSH with a verified host key
and Python 3 on the remote machine. A fixed reader requests up to 4 KiB
per listed file. Missing files or symlinks fail the whole read. The planner
cannot choose paths or commands. Use a dedicated read-only SSH account.

**All paired devices can trigger this disclosure without another prompt.**
The planner can misinterpret user input or untrusted attachments. Every
file in the grant must be safe to share with all configured planner
providers including backups. The selected provider receives the excerpts
in a second call for analysis. Replies can quote them in shared history
and subsequent turns. The reader does not clone repositories, change
remote files or automatically persist excerpts as project documents.

### Authorize local material on Linux

External access starts empty. Run
`bun apps/agent/src/super-agent/operator.ts resources FILE [PATH...]`
on the agent machine to print suggested JSON. This lists existing global
instruction files and skills directories, resolves aliases and includes
the supplied paths. It grants no access. Remove unwanted entries, check
every canonical target and give the resulting JSON to the agent in
`TRINE_SUPER_RESOURCES` on its next start. The `registration` must exactly
match `TRINE_SUPER_SUBSCRIPTIONS`. The `roots` array accepts up to 64
absolute canonical directory or Markdown file paths. Remove the variable
and restart to revoke all external reads. A malformed configuration or
missing root can prevent the workspace from opening.

**Every pairing with full access can read Markdown under each listed directory**,
including hidden and untracked material. Prefer individual files or narrow
directories. Never list a home directory, credential store or untrusted
writable tree. Review existing pairings before enabling access.
A directory grant permits relative Markdown names. Child symlinks and
hard-linked files are rejected. Select a file directly to share a single
resolved global rule. The index lists project instructions and skill names.
A skill body loads only when selected. Store additional Super Agent rules
and skills as project documents and attach them the same way.

Choose an approved path or include a unique configured path in a draft
to preselect it when opening the panel. For a handoff, enter the task
slug and choose **只读预览**. The agent reads the level-two 接续指引 section
of the task README under the repository's private tasks directory.
It honors a single repository-local `marginalia.dir` directory name,
ignores Git includes and checks the reverse pointer for linked worktrees.
Both the main and linked checkout must be listed. For a Markdown file
enter its relative name ending in `.md`. Reads are bounded to 64 KiB
and 16,384 characters. The preview goes to the requesting device only.
No instructions, tools or commands run from this content.

**加入本轮附件** takes a snapshot for the draft. Repeat to use multiple
projects. Sending the draft shares those snapshots with every provider
participating in that turn under the existing attachment limits. Use
single-provider routing when required. Paths typed in the message itself
are also sent. Review the draft before sending. Attachment names include
a source identifier or project and version. Answers may quote inputs and
be included in future history. The isolated subscription processes receive
no new mounts. External directories remain read-only. Repository changes
still require the separate pinned development workflow.

While two independent text branches run, the same panel can stop one
branch by task, attempt and role. An outstanding call drains and can still
incur charges. Its answer is discarded and the surviving result is shown
without merging. Use task cancellation for the whole group. Uncertain
invocations still require operator review. Restart never resumes a writer
or repeats a provider call. Older versions ignore the document table and
resource configuration. Preserve the current database and witness together
when rolling back.

## Native CLI registration

On Linux with a systemd user manager, cgroup v2, bubblewrap and Python 3,
run `bun apps/agent/src/super-agent/operator.ts init-native FILE HOME DEVICE [REPO [--snapshot|--google]]`
from the repository. See the file and pairing requirements below. An optional
public GitHub repository enables GitHub-only briefing by default. Both
native commands accept one flag after the repository. Use `--snapshot`
to read local counts or `--google` to pin a separate OAuth grant prepared
before registration. See [weekday briefing](#optional-weekday-briefing).
Omitting the repository disables briefing. This creates a new
automatic registration. Existing registrations never acquire native access.
Activation uses the same environment variable and device opt-in as below.

The driver uses the current user's local Codex ChatGPT, agy consumer and
Claude Pro/Max sessions. Each operation checks one private login file inside
a disposable namespace. A temporary in-memory home receives the checked
login. No project, ordinary history, user settings or API key environment
is mounted. The CLI can reach the network. Tool restrictions depend on
the installed CLI, including agy deny rules and a pre-tool hook. Tool events
invalidate a response. Do not use untrusted binaries. Refreshes made by an
ordinary login are visible on the next call. Isolated changes are discarded.
On an expired Claude credential, the running agent asks its existing usage
tracker to refresh once and rechecks the local login without sending a prompt.
Expired logins may still require renewal through the ordinary CLI. The native
host honors the three engine binary environment overrides. Keep all three
engines enabled in `TRINE_ENGINES`. Changing the
pinned account requires new registration.

Codex and Gemini usage is read on demand. The host also reads a matching
Claude usage cache and uses fresh session summaries for effort hints.
No background poll is added. Low headroom favors lighter effort. Claude
uses Haiku or Sonnet, Gemini uses Neon low or medium, and Codex uses its
default model at low or medium effort. Unknown limits follow automatic
policy. A CLI timeout stops the entire transient service, including children.

## Subscription development

A new registration can include **one trusted Git project**. Use the same
Linux prerequisites and private operator directory as above. Run
`bun apps/agent/src/super-agent/operator.ts init-project FILE HOME DEVICE MANIFEST [REPO [--snapshot|--google]]`.
The optional repository and source flag work as in native CLI registration. The absolute
manifest path must point to a private, owner-only JSON file. Provision it
outside the checkout and agent backups. It contains these fields.

| Field | Meaning |
| --- | --- |
| `label` | Project name visible on the paired device |
| `root` | Canonical path to the trusted main checkout |
| `base` | Full 40-character Git commit at HEAD |
| `implementation`, `tests` | Each an array of one to eight approved relative source paths |
| `verify` | Trusted local Python 3 program as a string, at most 32,768 characters |

The program receives JSON on stdin with the final file contents under
`files`, keyed by relative path. It must independently exercise the expected
behavior and run the generated tests. Return exactly `PASS` on stdout only
after success. Return `FAIL` for a failed assertion. A crash or timeout
leaves local verification resumable. It runs under the offline Linux
sandbox with a 45-second limit. No package install, credentials or network
access is provided. Do not put secrets in the program or source files.

Use committed, non-executable UTF-8 source files, up to 16 KiB each and
24 KiB total. Paths are restricted to simple directory and source names
(see `project-worktrees.ts`). Symlinks, hard links, changed selected files,
changed local Git config, ambiguous HEAD or an unexpected revision stop
the job. Use an ordinary checkout with a loose local branch ref or detached
HEAD. A different project, file list, test program or revision needs a fresh
registration. The operator must protect the checkout against concurrent edits.

The paired device sees the selected paths. **发送源码并开始修改** sends the goal
and those committed files to Codex and Gemini. They independently propose
implementation and test replacements. Gemini takes implementation when
its estimated headroom exceeds Codex's by more than 15 percentage points.
Each response is limited to 8,192 characters. Trine validates paths and
stages both proposals in separate detached Git worktrees. An isolated
repository borrows the original object database and materializes only
approved paths. A third tree holds the combined result. Non-overlapping
edits to one file use a three-way merge. A conflict preserves both trees
and stops before review. Inspect both versions and submit revised
instructions to try again. Claude receives the goal, original files and
candidate for independent review. Only an affirmative review and passing
local checks produce a delivery. Ordinary messages cannot modify registered source.

The panel lists the five most recent reviewed, delivered or accepted
candidates. **恢复验证** uses the stored bytes and runs only local checks.
A result card connects the original request to the review summary and
check status. **查看修改详情** shows the saved report and available diff.
Results without a matching request appear separately under **项目的其他结果**.
**继续修改** copies the original request into the draft, keeping unsent text.
Submitting it starts from the registered baseline, without the prior patch.
**确认完成** records the
decision for that exact candidate without invoking a provider. Operator
command `projects FILE` lists up to twenty run IDs, phases and digests.
The full patch remains at `FILE.work-ID/candidate.patch` beside the private
worktrees. Reports omit a patch longer than 7,000 characters. Only use a
patch with a matching delivered or accepted record. Treat intermediate
files and model-generated code as untrusted. No automatic cleanup, merge,
push or deployment occurs. An interrupted provider operation still follows
the unknown-turn recovery procedure below.

## Register a host

Use a fresh agent home with an existing trusted pairing and a separate private
operator directory as described in the [text pilot](SUPER_AGENT_PILOT.md).
The two text modes use the same task store location. Never reuse an existing
pilot store with a fresh witness. In a trusted provisioning process call
`initializeSubscriptions(path, home, deviceId, accounts)` in `pilot.ts`.
The three pins (`codex`, `gemini`, `claude`) are lowercase SHA-256 digests
of stable, non-secret account and provider identities. Keep the file and its
witness separate from agent backups. Do not store tokens in a pin.

Set only `TRINE_SUPER_SUBSCRIPTIONS` to the absolute registration path on
the intended agent. Combining it with `TRINE_SUPER_TEAM` or
`TRINE_SUPER_PILOT` disables the optional module. Registration is separate
from enabling the workspace in machine settings. Both endpoints must
negotiate `subscriptionText`. Old clients cannot open the workspace.
The agent filters encrypted announcements per pairing, including retries.
Automatic mode advertises `pairedChat: false` for every pairing. Older agents
may advertise chat-only access or omit the field.
Re-pairing requires a fresh workspace token. The agent
checks permissions on requests even when a client still shows old controls.
The briefing panel and subscription prompt describe the configured sources.
Older agents without source metadata receive a general disclosure.

## Automatic text dispatch

For a fresh registration use `initializeAutomaticSubscriptions(path, home,
deviceId, accounts, dailyRepo?, google?, options?)` with a trusted host
passed to `superAgentFactory`. Set `options` to `{ githubOnly: true }` to
use only the configured public repository. Existing registrations retain
their manual approval policy. Never replace a registration in place.

On any paired device, switch from **会话** to
**Super Agent**. Start typing in **新对话**. The first submission uses up to
48 characters of the input for the topic title. The title and topic are
stored on the agent. Unsent drafts and reading positions stay in memory
until reload, client replacement or a workspace generation change.
If sending fails after creation, refresh and check the topic and task
records before submitting again. Reconnecting never initiates a new task.

New clients use **未关联项目** for automatic text if the agent advertises
`unboundChat`. Select the registered project under **+** to use its scope.
The planner reads recent turns only from the same topic and project scope.
The agent still validates the execution environment. Unbound text cannot
authorize a source action.

The open workspace syncs every five seconds while visible, including during
typing. It also refreshes on foreground and reconnect. Topic numbers
(`#S`) and task numbers (`#T`) use their creation event positions within
one store. Gaps are normal. Replies and reports appear in message order.
Expand **查看过程** to inspect recorded steps. Reports outside the recent
five remain readable in the original messages. Confirmation is optional.

On desktop, Enter submits text and Shift+Enter adds a line. On mobile,
tap the send button. For source sharing, open **+ → 附上项目文件并请求修改**, check the listed
files and explicitly select **发送源码并开始修改**. Switching back to text
leaves the files out. Linking a task shares its status without copying the
original conversation or dispatching it again. Use **自动化** to manage
briefings separately.

### Delegating a long-running Codex task

With automatic subscription text enabled, select the flag in a topic or the action below a reply.
Review the proposed objective, select a project directory and explicitly authorize a separate
[long-running task](LONG_TASKS.md). Codex runs in an ordinary session under those settings.
The read-only subscription host keeps its existing permissions. Delegation sends the selected
text without the topic history or attachments. The topic can show progress and open the history
of linked jobs. To review the outcome, generate a draft in the topic, inspect its evidence
summary and send it through the usual subscription flow. This can use additional subscription
capacity. A follow-up job needs its own authorization.

### Reading long topics

With `historyPage`, opening a topic or reconnecting reads one window after
authorization. A page contains up to 60 timeline entries, counting tasks
and messages separately. Long text can shorten a page. Up to four active
tasks are included independently of their age. Open **在途任务** for more.
Scroll to the top or choose **查看更早记录** for the preceding page.
Use **查看较新记录** or **回到最新** to return. The sidebar lists 50 topics
at a time and keeps the selected topic accessible. Search filters the
displayed list. Choose **更早话题** to browse older topics.

Task numbers stay the same across pages. Opening details loads the task's
activity and replies in the selected topic. An older running task referenced
in an amendment can require a lookup before sending. The browser retains
page cursors and reading positions in memory. Reopening the connection
requires a new workspace token. The agent adds local SQLite indexes and a derived
topic-to-task table on first open, which can take time and extra disk space.
The old protocol remains available if either end lacks paging support.
No history is deleted. Reading pages makes no model calls and leaves
the model's context limits unchanged.

### Finding work across topics

Open **任务中心** to browse ten tasks per page, newest first. With
`taskPage`, changing the status filter searches all topics and returns
to the first matching page. **待我处理** includes outstanding approvals,
tasks awaiting verification and work waiting for intervention. It skips
ordinary answered turns and superseded attempts, even though both use
the stored waiting status. A task linked to two topics appears once.
Follow the topic link to see the discussion. On a phone, open the
navigation drawer to find **待我处理** and close details to resume typing.

The agent returns a count and task IDs over the encrypted connection.
The client reads individual task details with the same access checks as
before. No model calls are needed. Results reflect the latest refresh.
If another device handles work, tasks can move between pages. With an
older agent the client filters only the displayed page. Check subsequent
pages for older requests.

### Pictures, files and saved prompts

Use the quote button to insert a prompt from this device's ordinary chat
settings at the cursor or replace selected text. It remains editable until
you send it. Automatic subscription hosts advertising `inputFiles` also
support the paperclip, **+ → 图片 / 文件**, paste and drop in the composer.
Remove an attachment with its × button. Sending attachments without a
question uses **请分析所附内容。** as the goal.

- Choose up to four attachments per message, subject to the device's lower
  count preference. PNG, JPEG, WebP and GIF images up to 20 MiB each are
  converted locally to static JPEG previews with a longest side of at most
  1600 pixels. Check small text after compression. UTF-8 text, source code,
  Markdown, JSON and CSV share a 16,384-character budget. PDF and Office
  documents are unsupported. Encoded image data and text combined may
  occupy up to 327,680 characters. Excess input is rejected before sending.
- These inputs travel inside the encrypted task command. The agent holds
  contents in memory for this turn and retains names for task display.
  Each participating provider, including a replacement planner or worker,
  receives the attachments. The extra input can increase usage. Do not
  attach credentials or sensitive data. The next turn does not reattach
  the originals, but prior answers may quote them.
- The native driver supplies Codex with generated image paths in its
  disposable workspace, Claude with image content blocks and Gemini with
  ACP image blocks when supported. Unsupported media capability stops
  the request. Local attachments cannot authorize repository edits.
  Remove them before switching to a source operation or saving a note.

### Main conversation and routing

In automatic mode, **发送** authorizes the routing mode under the draft.
When both peers support `orchestrate`, the composer defaults to **主 Agent**.
With `plannerOrder`, open the mode button below the draft to choose Codex
low (OpenAI), Gemini Neon low (Google) or Claude Haiku (Anthropic) as the
default planner. Codex low remains the initial choice. Both backup slots
start off. Set the first backup to enable the second. Clearing a slot
removes all later entries. Each engine can appear only once. The browser
saves these preferences separately for each machine. Each send carries
its own ordered list, including while queued. By default each send starts with
the preferred planner again.

For an existing topic, **当前话题与项目** can pin a single planner for
this page and project scope. This overrides the machine order and disables
planner fallback until you select **跟随机器设置**. It leaves saved preferences
and worker selection unchanged. The pin lives in the open workspace
component. Other windows and devices keep their own selections.

With `matterHistory`, prefix each related message with the same label,
for example `【事项：白屏】调查登录失败`, then `【事项：销售】准备提纲`,
then `【事项：白屏】继续`. The third turn sees the first question and its
available reply. Use 1–48 characters inside the label after the full-width
colon, without nested brackets or line breaks. The label remains in the
question sent to the model. Omitting the prefix selects unlabelled history.
Malformed prefixes beginning with `【事项：` block a managed send.
Use the current web client and agent together. Older agents have no
matter filter. Older clients can display labels as ordinary text.

When a backup is configured, **同事项优先沿用上次主控** lets the browser
move the most recent matching planner with a returned step to the front
of this send's list, even if it was a backup. This is off by default.
It uses tasks in creation order from the original topic, project
and environment revision. It skips cancelled and superseded tasks.
A page pin takes precedence. A planner absent from this browser's saved
list cannot be promoted. If earlier pages might change this choice, pressing
**发送** first checks the label and project scope with the authorized agent.
If the order changes, review it and press **发送** again. This lookup
does not send the draft body or attachments to a provider.
The choice is local to this browser and machine. It adds no model call.
It makes no assumption about provider cache hits.

Only definitive quota exhaustion can advance the submitted list. The agent checks
the next account and validates the live session before handing off.
An identity mismatch, disallowed billing, timeout, disconnect, ambiguous
error or malformed plan stops the turn without switching planners.
Standbys apply only to planning, never to worker failures or project edits.
Task details show the actual engines and refusal records. No paid API
fallback is enabled. Older clients send the original Codex-only choice.

Each planner invoked receives the message and up to three recent main-agent turns
from the same original topic, project scope and pinned environment. At dispatch the host
looks back at up to 12 prior tasks in the same matter and environment
revision, excluding cancelled and replaced work, truncating each eligible
question to 600 characters and each valid answer to 1200. Linked tasks from
other topics, local-rule messages, notes, reports and source operations
are excluded. User-pasted text is part of the question. The agent stores a
SHA-256 digest of the label in the local task database alongside the usual
task records. Earlier records remain unlabelled. The filter narrows context
selection within a shared workspace. It does not restrict what authorized
devices can read. Downgrading to an older agent removes the filter.

The three-turn limit bounds the excerpts sent per planning attempt.
It does not cap the entire request, cumulative usage, or the time to
open a long topic. The current message, instructions and optional files
also count toward provider input. Each fallback can receive the same
context. Workers may receive assignments and prior outputs. For a
one-off request that should omit history, select **仅发送本条**.
The web client still synchronizes the event log and loads the selected
topic's tasks and messages. A cold reconnect can take longer on a large
workspace.

The planner can answer, request a local progress summary, point to cancellation
controls, request a project operation, assign one job, run two dependent jobs or request two independent
jobs and a merge. The host validates a closed JSON schema and permits at
most four Trine calls per message plus up to one extra attempt per enabled
backup (six total with both backups). Native CLI retries may cost extra. Malformed plans stop before delegation.
The selected Codex, Gemini or Claude workers receive the current question
and model-written assignments, which may contain details from prior turns.
Later steps also receive earlier results. Only the providers needed for each
stage are checked. The model cannot authorize file sharing, cancel tasks,
change an active job or run arbitrary tools. Follow-ups run as new tasks
after earlier work finishes. Use **查看进度** for live activity while waiting.

Select **仅发送本条，使用本地规则** under the mode button to exclude history
and skip the planner for subsequent text sends in this workspace view.
This switch is saved alongside the planner order. With older agents the
switch remains temporary. With local rules, short questions
normally go to OpenAI (Codex) alone. Requests for cross-checks, recognized
complex work such as comparing designs, fenced code and long messages
(over 900 UTF-16 code units) normally use collaboration. These heuristics
can misclassify a request. In collaboration, OpenAI and Google receive the
task text and Anthropic receives the same text and both answers. No topic history,
references or reports are added automatically. Text pasted into the task
is shared. Recording a message alone does not send it to any model.

### Concurrent input and task details

Automatic registrations admit five managed text turns. At most four
groups can hold model capacity at once, including up to three worker groups. Each registered provider account has one planner
slot and two worker slots. A parallel group reserves both worker slots
on its respective providers together. The next decision in a conversation
waits until the previous planner requests a worker or commits a direct reply.
A short follow-up can run while three groups work and a fourth waits for
a worker. Once all five turns are occupied, later messages queue. Overlapping calls can consume subscription
quota faster. Results appear in completion order with links to their
original requests. Local-rule sends and project operations still run
exclusively. Manual approvals retain their existing behavior.

Waiting counts toward the five-minute deadline. Every dispatch and handoff
uses the submitting device's pairing and connection. Disconnect, expiry and
restart never resume pending requests. A provider outcome marked unknown
blocks further dispatch until reviewed. Already issued calls may still
complete. No call is retried to resolve uncertainty.

On screens at least 1180 CSS pixels wide the active task list opens
automatically unless dismissed. Use **在途** to reopen it or browse it
on smaller screens. **定位到对话** takes you to the request. Step numbers
such as `#A12.2` identify the second recorded step of `#T12`. Expand a step
to inspect upstream and downstream roles inferred from recorded execution.
The count covers steps already started. It cannot predict future work.

In main-agent mode, submit a bare task or step number in its topic
(optionally followed by **进度如何？**) for a local lookup without a model
call. To change a managed assignment while a worker is running, send
`#T12 补充：只在弱网发生` in the same topic and project scope. The client
includes the original request text and new instructions in a new task.
Only newly attached files accompany it. Verify the displayed planner and
project before sending. This replaces the whole assignment, including any
pending review, and may incur a new set of calls. Other tasks keep running.

When both ends support `branchRevision`, use a running parallel step
number instead, for example `#A12.3 补充：只在弱网发生`. Check the worker
and merge engine shown before sending. The sibling must already have
returned, and neither request may have attachments. This creates a new
task without calling a planner or sending recent history. The original
worker receives its assignment and amended prompt. The original merge
engine receives that prompt, the new answer and the retained sibling
answer. This can consume two more model calls. A refused replacement
worker cannot deliver the unchanged sibling alone. Use a whole-task
amendment when both assignments need to change.

The agent checks the original task and attempt IDs and records the
replacement atomically with the new request. An old call can finish but
cannot publish its reply or start a later review. A failed replacement
does not restore the old task. A stale target or an unsupported agent
can reject the command. Check the conversation before resubmitting.
Upgrade the agent and web client together for amendments. Existing tasks
and approval settings are retained. The local store adds a table linking
the previous task and attempt to the new task. Older agents continue
to serialize text requests and cannot process replacement commands.

For attachment-free parallel plans the registration database records
the attempt, provider roles and SHA-256 digests of assignments and
validated branch answers. The workspace stores the replacement target
role alongside the task and attempt link. Task details can show the
source of a retained branch and the planned merge provider. Plaintext
intermediate answers for reuse live only in memory during execution
and pending revisions. Restart preserves provenance and does not replay
calls or restore reusable answers.

When the machine advertises `workflow`, the paired client requests
per-task records. The local registration database retains the task,
attempt and turn IDs, role, engine, requested model or effort when known,
start and end times, and observed status. These records contain no prompt,
raw provider output or credentials. They follow the lifetime of the local
registration database. The paired client reads them over the encrypted
task channel along with the candidate digest where available. Older
clients omit the request and older tasks may have no step records.
A returned call alone does not establish successful review or testing.

Machines advertise adaptive routing with `adaptiveText`. Updated clients
send `directOnly` for single-engine drafts. A route mismatch blocks the
request. Clients request the new `direct` step only when supported. Older
clients may still show the three-provider notice and omit direct steps.
Older agents retain the fixed team route. Manual approvals are unchanged.

For local-rule collaborative text, Codex and Gemini prepare answers in parallel and Claude combines
them. For registered project edits, Gemini handles implementation if its
remaining allowance exceeds Codex's by more than 15 percentage points.
Otherwise Codex handles implementation. Missing values use 50 for routing
only. The other engine writes tests. Claude reviews the combined changes
before local verification. Native hosts select a model or effort level per
call. These choices never authorize source sharing.

Direct answers check only the Codex account. A refusal ends that turn
without contacting another provider. For local-rule collaboration Trine checks all
three subscription accounts before preparation and again before handoff. Automatic registrations, including existing ones
after upgrade, allow explicitly unknown quota, overage and native retry
settings without prompting. Retries can consume additional allowance.
**If overage cannot be read, the provider may charge extra.** Known
exhaustion, enabled overage, missing evidence fields, unexpected identities,
tool access and paid API fallback stop dispatch without an approval dialog.
Hosts must enforce the same policy at invocation. An interruption
after dispatch can still require local outcome review. No external action,
repository write or publication is authorized.

A host may throw `QuotaRefused` only for a definitive quota rejection.
A generic 429, timeout, or model text is insufficient. In local-rule collaboration, if one preparation
is refused, Trine waits for the other and returns its valid text directly.
If quota runs out before or during integration, it returns both preparations.
These replies are labelled as unsummarized and may be truncated. Two
definitive refusals end the turn as `exhausted`. An ambiguous failure in
either parallel request still blocks replay. No replacement request is sent.
Manual approval policies are unchanged.

This registration requires both peers to negotiate `automaticText`.
An older client cannot open it. Older agents reject the registration.
Drain before rollback and preserve the registration, witness and store.

### Project notes across topics

On a device with full access to the automatic workspace, choose the task project and select **保存为跨话题项目记忆**
to save a note without invoking a model. The workspace shows the five most
recently saved active notes for the registered project, environment version
and fingerprint, with source topic, cursor and revision. Ordinary messages
and briefing copies stay out of this list. Refresh to see corrections and
withdrawals from the original topic. Notes use the existing plaintext
message store. The cross-topic list requires full access. All paired devices
can read the original messages in shared topics.

**加入草稿** copies the displayed text into the current draft. This copy
is independent. Withdrawing or editing its source does not change the
draft or retract a sent task. Automatic dispatch never adds the notes
to a request on its own.

## Send a task with terminal approval

Run `approveAtTerminal(path, host)` from the trusted operator process for
each task. No API key is requested. Only one turn may be outstanding.

1. Within two minutes, inspect both serialized inputs. They include the
   task and selected context, possibly history and references. Enter
   `SEND` to send the implementation request to OpenAI and the sample
   request to Google in parallel.
2. Read the exact integration input. It includes the original task context
   and both untrusted answers. Enter `SHARE` to release it to Anthropic.
   Declining here leaves the first two requests consumed.
3. The final text returns to the topic. No code is executed or applied.
   The agent allows five minutes overall. The operator allows 165 seconds
   from first dispatch, including the second confirmation. Each provider
   receives at most one invocation from Trine per turn.

Under the default strict policy, the operator must check the provider, signed-in identity, current quota,
tool restrictions and absence of API fallback on every call. Enforce these
checks at the actual invocation, disable retries and prevent inherited
credentials, tools, hooks and unrelated session data from entering the
request. Honor cancellation and deadlines. An unknown quota or an
unverifiable identity must block dispatch. Trine relies on the host for
these guarantees. A login status alone cannot establish them.

For manual approval, the host must perform an asynchronous, read-only `refresh(signal)`
before the first preview and after each approval. Honor the abort signal.
The synchronous `inspect` must reject stale evidence and explicitly report
`overage: false` and `retries: false` alongside the existing checks. Hosts
without these guarantees cannot dispatch after upgrade. Recheck atomically
inside `invoke`. A failed refresh after the first approval cancels the
unsent turn. A failure after preparation leaves the turn for operator review.

Requests consume subscription allowance. Strict mode relies on the host to
exclude additional charges. There is no monetary cap or verified usage
receipt here. Missing usage stays unknown. Cancelling a task cannot retract
data already sent. Closing a browser does not prove the pairing disconnected.

## Stop and recover

Disable the workspace before draining and removing the registration
variable. Retain the latest task store and independent witness. A failed
or interrupted dispatch may leave an unknown outcome, blocking new turns
across restarts. Use the text operator's `list` and `resolve` commands
only after stopping the previous operator and checking all three accounts.
Resolution does not resend a request. The API pilot's `approve` command
cannot authorize a subscription turn.

## Upgrade and rollback

### Before upgrading

1. Record the current versions, startup settings, pairings, enabled state,
   relay and agent cursors, and a known task number and result. Keep the
   previous binaries and web build. Drain active work, including ordinary
   sessions. Resolve uncertain requests only after checking their outcomes.
2. With writers stopped, take a consistent private backup including SQLite
   sidecars. Preserve the agent home, both workspace directories and epoch
   markers if present, project artifacts, and the operator database with
   its independent witness. Protect the operator database and OAuth grants
   separately. Never supply a fresh witness for populated state.
3. Review **all** paired devices for access to shared history and subscription
   spending. Revoke untrusted pairings before upgrading an automatic workspace.
   Confirm all trusted pairings, account pins, project files,
   verifier and resource roots. Use a disposable project for new source
   sharing. Unknown overage settings can incur charges.

### After upgrading

Keep the existing registration and enable only one mode. Opening an
existing witnessed v16 store adds tables and indexes in place. It retains
the epoch, command receipts, saved switch and original pairing. Historical
turns have no retroactive step trace or matter label. New automatic stores
start enabled. With no registration a separate local message workspace
starts enabled on first use for all paired devices.

Reconnect clients to refresh capabilities. Verify an ordinary session,
the saved workspace switch, the original pairing and a historical result
before sending new work. Check task numbers within the same epoch. Never
re-submit an old message to check that it arrived. Confirm the next
briefing and active rules with the owner. The relay needs no schema change.

### Rolling back

1. While the current agent is available, stop local follow-up rules, pause
   briefing and revoke untrusted pairings. Older agents can
   leave grants and rules dormant on disk. They may be effective again on
   a later upgrade.
2. Disable the registered workspace, drain all work and stop its writer.
   Preserve the latest data, including unknown outcomes. Remove incompatible
   registration and resource settings from startup before using older code.
   An agent that supports local messages may expose that separate workspace
   when the registration is unset. Check its switch and pairing scope too.
3. Restore the previous binaries and web build. Keep current databases,
   markers, pairing records, receipts, cursors and witness together. Never
   downgrade by restoring a stale snapshot or editing the schema version.
   If a store cannot open, keep its registration offline and return to the
   compatible agent for recovery.
4. Reconnect and verify ordinary messaging. Before resuming registered
   work, check the saved switch, history and any unresolved calls. Older
   agents may lack matter filtering, extra pairing controls or local rules.
   Keep dispatch disabled if those restrictions are required.

## Local follow-up rules

In an automatic subscription workspace, choose a topic, then **自动化**.
Each topic can keep one rule. Up to twelve rules, including drafts and
stopped rules, can be kept on a machine. A GitHub or Google registration
is optional and remains separate. Existing users start with no rules.

1. Describe the goal for display. Choose one to eight linked tasks or enter
   the name of a saved project document as `project/name`. For a checklist,
   use one item per line, for example `- [ ] Test offline recovery`. The
   reader counts every matching line, including inside examples. It accepts
   a dash or asterisk and a space, x or X inside the brackets. A checked box
   records the document author's assertion.
2. Choose a trigger. All times use Singapore time. The agent samples local
   state every 30 seconds while enabled, even with the browser closed.
   Changes between samples merge into the latest observed state. A change
   that reverses between samples can go unseen.
   - **每日定时** checks once a day. Choose delivery every day or on changes.
     A missed run catches up only for the latest slot less than 12 hours old.
   - **事件与条件** checks initially and when the selected task, step or
     checkbox states change. Choose any change, outstanding items, or
     completion. Outstanding tasks include waiting, cancelled and pending
     verification states. Unchecked boxes count as outstanding.
   - **持续跟进** checks initially, on changes and daily. The first check
     counts toward the round limit. The rule finishes when all selected
     results have arrived or all boxes are checked. It pauses for a blocked
     task, three rounds without a new high in completed steps and items, or
     the round limit. The deadline stops it even without a new event.
3. Choose **生成并试跑**. Inspect the generated read-only plan, digest,
   sample counts and condition tests. Confirm to activate or replace it and
   reset the round count. The active plan keeps running during review.
   Replacing a different plan retains its predecessor for a fresh trial.
   To restart a paused rule, run a new trial and confirm it. Set a fresh
   deadline for an expired goal. Stop a rule before removing its history.

A text task counts as received when its final reply is recorded with a
returned direct, worker, refinement, merge or synthesis step and no
unresolved, interrupted or failed step. Planner-only replies, partial
branches and source work without a verified delivery need manual review.
This measures receipt, not answer quality. No rule executes a task again,
approves a patch, interprets goal text as instructions or calls a model.
Failed reads retry after one and two minutes, then pause. Changing the
checklist items or their order requires a new trial.

Reports appear in the automation panel with the last six checks and
their program versions. The topic shows the latest non-silent result when
the newest check warrants delivery. There is no external notification.
The task database stores plans, the approving device and grant binding,
evidence digests and counts in plaintext. Reports omit document contents.
All paired devices can see and manage rules. Revoking the
approving pairing pauses its rules at the next check.

Compatible clients request `watches` on the encrypted workspace channel.
Older clients cannot manage rules. Disabling Super Agent suspends checks
until re-enabled. Before downgrading, stop rules on the current agent.
Keep the task database and witness together. The additional tables remain
in place and an older agent cannot enforce or update follow-up rules.

## Optional weekday briefing

A new registration can pass a fifth argument to `initializeSubscriptions`,
the name of a public GitHub repository such as `example/app`. Omitting it
keeps briefing unavailable. Existing registrations retain their behavior.
Enable Super Agent and subscribe separately from a device with full access.
A registration with this new field requires a compatible agent. Older
versions reject it. Pause the rule and drain the agent before rollback,
preserving the registration, witness and latest task store together.

The agent checks every 30 seconds while running, including when the paired
phone is offline. On restart only the latest slot less than twelve hours
old is eligible. Automatic mode requires at least one current pairing before
collection and when saving results. Manual registrations require the original
pairing. A missing or unreadable pairing book suspends collection.

At 09:00 Singapore time on weekdays the agent requests the ten most
recently updated open issues and pull requests from that repository.
GitHub sees the public repository name and source IP. The request uses
no account credentials and follows no redirects. Only item numbers,
types and an update digest contribute to the report.

For snapshot mode a trusted local collector must atomically replace a private file named
by appending `.daily.json` to the registration path. It must be owned by
the agent user, accessible only to that user and at most 1024 bytes.
Supply a JSON object with `at` (Unix milliseconds at collection), `events`
(today's Google Calendar event count in Singapore time) and optionally
`unread` (Gmail inbox unread count). Never include credentials or message
content.
A missing, invalid, future, previous-day or over-one-hour-old snapshot
produces a partial report. Partial reports retry after one and two minutes.
For retries of the same period, the agent reuses successful source reads
less than five minutes old from the local task database. A failed source
is read again. Pausing cancels outstanding reads and retries. Subscribe again to start
a new comparison period.

The agent assembles the report locally without model calls and retains
plaintext report history in the task store. The paired workspace shows
the latest eight periods. It can copy a ready report into a new topic.
In automatic mode, only report text explicitly entered into a task is shared.

### Optional on-demand Google collector

To use a separate Google authorization, supply a private file named by
appending `.google.json` to the registration path, alongside the operator
database. Use a private directory (0700) and a regular file (0600) owned
by the operator. Keep the file outside the agent home and backups. It must
contain three required string fields, `client_id`, `client_secret` and
`refresh_token`, from a dedicated, already authorized desktop OAuth client.
Add the boolean field `"inbox": true` only for a grant with Gmail metadata
consent. The helper records this choice when run with `--inbox`.
Three-field grants remain calendar-only. If an older grant also has Gmail
permissions, collection stops until a fresh registration pins the intended
permissions. Never copy coding CLI credentials into this file. The operator obtains
consent separately. Use only these Google OAuth scopes.

- `https://www.googleapis.com/auth/calendar.events.owned.readonly` for the primary calendar
- Optionally `https://www.googleapis.com/auth/gmail.metadata` for the inbox unread count

To generate that grant from an existing Google desktop OAuth client,
put its downloaded JSON in a private directory with mode 0600 on the file.
From the source tree in a trusted terminal run

```sh
bun apps/agent/src/super-agent/google-consent.ts CLIENT_JSON REGISTRATION_FILE
```

Add `--inbox` only if you also want Gmail counts. The helper displays
a Google consent link and a random loopback port. Use a browser on the
same machine or forward that exact loopback port over a trusted SSH
connection before opening the link. Select the intended account and
check the permissions. The callback expires after three minutes and
the helper refuses to overwrite an existing grant. It does not change
the agent registration or enable collection. Revoke the grant at
Google when retiring the collector.

Pass the public repository as the fifth argument and `true` as the sixth
to either subscription initializer. This pins the file digest at registration
and replaces the snapshot reader for this registration. Replacing the
file, receiving a token without an explicit matching scope set, a failed
page or an unavailable authorized source makes the Google portion
unavailable. No fallback to cached data or another account occurs.
Use a fresh registration when changing the grant. Older agents reject
registrations with this option.

When a subscribed report is due, the agent launches a short-lived Bun
process that refreshes the grant with Google, requests only event statuses
for the Singapore day and, if authorized, the INBOX unread count. It
counts confirmed and tentative occurrences across at most ten pages.
The process returns only counts and collection time. Pausing the rule
cancels active collection. The operator and agent run under the same
OS identity, so local account access remains a trust boundary.

## Approval on a paired device

A trusted embedding can use `initializeMobileSubscriptions(path, home,
deviceId, accounts, dailyRepo?)` for a new registration. Pass the trusted
`SubscriptionHost` to `superAgentFactory(home, env, host)` in that embedding.
The stock CLI has no verified host and refuses this registration. The
terminal and paired-device modes reject each other's approvals. Upgrading
does not transfer authority from a terminal to a browser.

Only the pinned pairing can open the workspace. Both peers must advertise
`mobileApproval` and negotiate a live session. Open the workspace, create
a task and review both serialized preparation requests on the paired
device. Approve sending them to OpenAI and Google or decline. A separate
preview shows the original context and both untrusted results before
sharing them with Anthropic. Read the full preview, including the account
fingerprints. A second approval consumes a separate one-use ticket.
The same time limits, billing risks and recovery procedure apply as for
terminal approval. A rejected handoff cannot undo preparation costs.

Previews travel over the encrypted connection to that device. The two
decisions use online-only challenges with a five-second response window
after each click. A disconnect, changed pairing or restart invalidates
outstanding challenges. A closed tab alone does not guarantee cancellation.
Protect the paired browser as carefully as the operator terminal. Anyone
with control of it can authorize these requests. No approval allows
executing generated code, applying patches or publishing changes.

### In-app notifications

Opening a compatible briefing workspace opts that connected device into
encrypted status notices for the current agent connection. The app shows
a toast after a changed report is committed or when all collection attempts
fail to produce a complete report. After a final failure the next complete period is announced once, even
if the data matches the last successful period. Other unchanged periods
and intermediate retries stay silent. The notice contains only the status, with no report
text or source data. Reopen the workspace after reconnecting and check
history for missed updates. No OS notification or external message is sent.

### Optional reviewed dispatch and GitHub-only reports

For a new mobile registration, the seventh argument to
`initializeMobileSubscriptions` accepts two independent options.
Omission preserves existing behavior. Neither option is available to
remote callers. Older agents reject these registrations. Drain before
rollback and keep the registration, witness and current task store.

- `{ reviewed: true }` permits an explicitly unknown quota or overage
  setting and native retries (including unknown retry behavior). Both
  previews show the worst-case risk, even when current readings look
  favorable. Approving may incur extra charges. Decline if this is
  unacceptable. Trine never retries a dispatch. The host must still
  refresh before preview and after each decision, enforce the policy
  at invocation, and reject exhausted quota, enabled overage, identity
  drift, tool execution and API fallback. Missing fields fail closed.
  The terminal and existing registrations retain the strict policy.
- `{ githubOnly: true }` requires a public repository as argument five
  and an omitted Google flag (pass `undefined` as argument six).
  Reports explicitly mark Google disabled. No Google grant or snapshot
  is read. The agent still retries GitHub failures and suppresses
  unchanged reports. An outage in a configured Google source remains
  a partial report, with no automatic switch to GitHub-only mode.

Both modes still require a trusted embedded host for mobile registration.
No CLI login or credential is provisioned by these options.
