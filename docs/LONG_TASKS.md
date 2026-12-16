# Long-running Codex tasks

[简体中文](LONG_TASKS.zh-CN.md) · [Home](../README.md)

Give your paired machine a goal and a way to check it. You can close the browser after starting.
Keep the machine, Trine agent and signed-in Codex CLI available. Start with a small, isolated
project and a short deadline.

## First task

1. In **New session**, choose a machine, a specific project directory, Codex and **Long task**.
   For an existing Codex session, finish pending turns, approvals and queued messages, then use
   its session menu.
2. Enter the objective and constraints. State which files may change, which operations to avoid
   and when to stop. Allow up to 3,000 characters in total and at most 2,000 for constraints.
   The model receives this text. The permission profile controls operating system access.
3. Choose a model, reasoning effort and permission profile. Use the least privilege that works.
   Keep a human available for sensitive actions such as releases or credential use.
4. Add repeatable commands or project-relative file checks. Leave checks empty for manual review.
   Install necessary dependencies before starting.
5. Choose budgets and decide if restart and quota recovery are allowed. Review the project,
   goal, checks, access and potential usage before confirming.
6. Open the status strip in the session for progress, blockers and evidence. The machine page
   lists current and previous tasks.

On a phone, the form scrolls the focused field above the keyboard. If a landscape keyboard
leaves less than a line of space, Trine closes the keyboard. Rotate to portrait and tap the
field to continue. The text stays in the open form.

Before closing the browser, check notifications on the task form or active task details.
Enable system notifications, grant browser permission and unmute the session on each device
that should receive alerts. You can also manage them under **Settings → Devices and connection**.
On iPhone, open Trine from the Home Screen. A lock screen may show the title or first input.

Try this goal in an empty project.

> Create result.txt containing the lowercase word ready and one newline. Change only this file.
> Check the bytes and report the result. Do not use the network, install packages or commit.

Add this command as a check.

```bash
printf 'ready\n' | cmp - result.txt
```

For a Bun project you can also add `bun run typecheck`, `bun test` and `bun run build` as separate
checks if the project provides them and they work offline. Check a real output as well. Use a
precomputed SHA-256 for artifacts with known content.

## Reasoning and permissions

Agent 0.33.0 discovers native goal support from the running Codex App Server. The machine's
model catalog supplies reasoning efforts. Persistent is available in ordinary and long-running
sessions on compatible models and may increase usage. A native goal starts follow-up turns
automatically with or without Persistent. Recheck effort after changing models.

Use agent 0.33.2 or later. Sessions using Persistent wait for the new
process's model catalog. If loading fails, refresh the catalog and check your settings before
resending. In an ordinary session, a change to permissions, directory, model or effort, or a
Codex process exit, cancels queued messages that have yet to reach Codex. Review the settings
and session progress before resending.

| Profile / `engineMode` | Model access | What can still interrupt work |
| --- | --- | --- |
| `read-only` | Read and analyze in a sandbox | Requests outside the sandbox go to you |
| `workspace` | Write in the workspace sandbox | Requests outside the sandbox go to you |
| `workspace-auto-review` | Codex independently reviews eligible requests and may allow access beyond the sandbox | Review can add usage. Some decisions still need you |
| `workspace-unattended` | Write in the workspace sandbox without asking for escalation | Network or out-of-scope operations may fail |
| `full` | Unrestricted tools and filesystem access without approval prompts | Other files, accounts and services are at risk. Use only in trusted environments |

Ordinary session defaults and saved preferences stay intact. The task form starts from the
current session or new session settings and requires an explicit choice for full access. Local
scripts default to unattended workspace. Pause to edit the task's settings. The selected model
and effort stay with the session. When releasing it the agent keeps the stricter of its original
and current permission profiles. A thread with no previous messages returns to at most manual
workspace access. Choose a specific model and effort to override the Codex defaults.

If a session already has a native goal, inspect its status, elapsed time and consumption before
confirming **Link and pause**. This preserves usage. New settings and the new objective take
effect on confirmed resume. If another client owns the thread or its goal changed, check the
original client first. Only one writer can own a thread at a time.

If Trine reports that the native goal changed owners, check the other client and any work
already done. Stop the detached task to unlink its history. Trine leaves the replacement
goal alone. To manage that goal here, review it and explicitly link and pause it before
resuming. Recheck the permissions, budget and remaining work.

## Verification

Once Codex reports the goal complete, the agent waits for the last turn, child work and approvals
to settle. It runs up to six checks in order, stopping on the first failure. File checks that
precede commands run again after those commands.

Describe the finished artifact and how Codex can check it. Asking the model to wait for
Trine's verdict before finishing can leave it blocked. Avoid asking it to claim completion
after a known failure. If Codex needs more information, read the reason, supply the missing
details and resume. Independent checks begin only after the native goal completes.

- Commands are limited to 2,000 characters. They run with Bash `-e` and `pipefail`, no interactive
  input, no network, a separate home and temporary directory, and a restricted environment.
  Read-only tasks cannot write to the project. Other profiles can write to at most the workspace
  and private scratch space, including when the model had full access. If the Codex sandbox is
  unavailable, verification stops.
- File checks require regular files. Traversal, symbolic links, hard links and sensitive paths
  are rejected. Evidence includes size and SHA-256 when available. Presence alone says little
  about correctness.
- Each attempt records its checks, outcomes, exit codes, durations and bounded diagnostics. In Git
  projects the agent also tries to record the initial and final commits and working tree status.
  Pre-existing changes can appear in this summary. The original session holds the fuller history.
- On failure the agent sends the failing condition and trimmed diagnostics back to the same goal
  for repair within budget. Neither model output, a successful CLI exit nor goal completion alone
  grants a pass. With no checks, inspect the report and artifacts before accepting or continuing.
- Use repeatable checks you trust. The model can change project tests or scripts. Protect important
  outcomes with an independent assertion, a fixed digest or human review. Keep secrets out of
  prompts, checks and output. Avoid checks that publish, charge money or delete data.

## Limits and interruptions

| JSON field | Default | Meaning |
| --- | --- | --- |
| `maxMinutes` | 480 | 1–43,200 minutes from creation, including pauses, offline time and waits |
| `tokenBudget` | 300000 | 1–100,000,000 native goal tokens |
| `maxRetries` | 3 | 0–20 retries shared across automatic recoveries and repairs |
| `maxFailures` | 3 | 1–21 consecutive failures. No further retries at this threshold |
| `stallMinutes` | 30 | 1–1,440 minutes without progress |
| `waitMinutes` | 60 | 1–10,080 minutes waiting for a decision |
| `verifySeconds` | 300 | 1–3,600 seconds shared by one verification attempt |
| `autoResume` | false | Allow automatic recovery when the agent or Codex process restarts |
| `resumeQuota` | false | Allow retry after a known quota reset |

Codex reports goal tokens. Context, cached tokens, review and final calls can make thread or
account usage substantially higher. A turn can cross the threshold. The budget is an approximate
limit. Tasks use the local CLI's login and billing settings. Check subscription or metered usage
before leaving work unattended.

- Extra instructions are bound to the current task and revision. Refresh an older view before
  taking control on another device. Pause interrupts current work and prevents further turns.
  Earlier writes and external effects remain.
- Both cancel and stop end execution, clear the native goal and retain task history. Clear a
  completed goal to reuse the session for a new task. Archive to organize history. If stopping
  is unconfirmed, check the original process and thread before attempting other work.
- Temporary failures back off from five seconds to five minutes. Resuming a running goal after
  agent restart consumes a retry. A retry already scheduled before restart counts once. A quota
  retry requires authorization, a reset time and time left before the deadline. Restart recovery
  has a separate opt-in. Login problems, interrupted approvals, uncertain ownership or an
  interrupted check can require human review. Check for side effects before resuming.
- Model reports and tool activity update progress. Repeated identical activity, heartbeats and
  process restarts alone do not reset the stall timer. The ledger retains the latest 100
  transitions and up to 22 verification attempts. Start another task if you exhaust that limit.

## Scripting

Set `TRINE_LONG_TASK_CONTROL=on` on the **running agent** and use the standard safe restart.
The switch is off by default and independent of `TRINE_SESSION_CONTROL`. Use the same operating
system account and agent home. Keep the control socket and home private. Local commands and
paired devices share one task record.

Run from the repository root. This example creates a temporary Git project and prints the task
UUID before starting. Keep the UUID to look up the task after a connection failure.

```bash
export PROJECT_DIR="$(mktemp -d)"
git -C "$PROJECT_DIR" init -q
spec_file="$(mktemp)"
cat > "$spec_file" <<'JSON'
{
  "objective": "Create result.txt containing ready and one newline. Change only this file.",
  "constraints": "Stay offline, do not commit or access other directories.",
  "engineMode": "workspace-unattended",
  "maxMinutes": 30,
  "tokenBudget": 50000,
  "maxRetries": 2,
  "autoResume": true,
  "checks": [
    {"type": "command", "command": "printf 'ready\\n' | cmp - result.txt"},
    {"type": "file", "path": "result.txt"}
  ]
}
JSON
task_id="$(bun -e 'console.log(crypto.randomUUID())')"
printf '%s\n' "$task_id"
bun run dev:agent -- task start --id "$task_id" --cwd "$PROJECT_DIR" --spec "$spec_file"
bun run dev:agent -- task events --id "$task_id" --timeout 1800
result_code=$?
bun run dev:agent -- task result --id "$task_id"
printf 'exit=%s\n' "$result_code"
```

- `start` takes exactly one of `--cwd` and `--session`. The same ID and request return the
  original task. Omitted settings use the defaults above. The model defaults to `default` and
  effort is optional. Check the model catalog before selecting `persistent`. The `full` profile
  requires `--allow-bypass-permissions` for start, edit and resume.
- `task inspect --session SID` reads the native goal. To link and pause it after checking,
  pass `--adopt STAMP` from the latest `native.stamp` to `start --session SID`. Stale stamps fail.
- `task list` accepts `--session SID`. Use `--before` with the returned `next` for the next page of
  up to 40 records. `get`, `status` and `result` read the complete record. Exit 0 on a read means
  the query succeeded. See `task` for progress, verifications and history.
- `wait` prints the final snapshot. `events` prints JSON lines on observed changes and can
  coalesce rapid updates. Use `history` to see transitions. Both readers reconnect on brief socket
  interruptions. The client never automatically repeats an unconfirmed mutation.
  `--timeout` is in seconds. Zero waits indefinitely. Ending the wait leaves the task running.
- Wait and event exit codes are 0 for a verified pass or manual acceptance, 3 for a decision,
  pause or unconfirmed stop, 4 for cancellation or termination, 5 for a limit, 124 for a wait
  timeout and 1 for a control error.
- `pause`, `resume`, `cancel`, `stop`, `clear`, `archive`, `accept` and `edit` require
  `--id UUID --revision N`. Read the current `task.revision` with `get` and review conflicts.
  Pause before editing. Supply the complete `task.spec` with `--spec FILE` for an edit.
  Use UTF-8 JSON up to 32 KiB. Protect these files and any captured results.

## Super Agent

On a machine with automatic subscription text collaboration enabled, start from a topic's flag,
an assistant reply or the workspace task entry. Confirm the goal, access and checks for the
separate Codex session. Track it from the topic. Open the evidence and generate a review draft.
Edit it before sending it through the existing read-only subscription workflow. Raw check
output, files, attachments and full conversation history are omitted. Review the report for
sensitive text. Confirm a new delegation before starting more work.

## Data and upgrades

- Settings, objectives and evidence travel over the paired, end-to-end encrypted channel. The
  relay reuses existing push hints. Delivery depends on connectivity, device permissions and the
  operating system. Automatic turns do not each generate completion alerts.
- The agent adds `long-tasks.sqlite` under its home. Protect the authorization identifiers,
  checks, reports, change summaries and recovery details like local session history. Revoking
  the authorizing pairing stops automatic execution when the agent sees the change. Another
  paired device can review the task and explicitly resume.
- Agent 0.33.1 enables SQLite WAL mode on existing ledgers in place. Protect the `-wal` and
  `-shm` files and leave them in place. Use the SQLite backup API or `.backup` for live backups.
  Copying only the main file can lose recent updates. After a write failure, check disk space,
  permissions and the actual work before resuming.
- On a write failure the agent tries to create an empty `long-tasks.sqlite.hold-*` file to
  block recovery from an outdated checkpoint. Include these files in backups. Older releases
  cannot read them. Let the current agent confirm a pause or clear and remove the markers
  before downgrading. If storage and the native goal are both unavailable, verify actual
  processes and files before assuming execution stopped.
- Agent 0.33.2 records the previous native budget and submission state while a goal change
  is pending. Resolve edits and retries before downgrading. Earlier agents cannot read these
  pending records. An older edit with an unknown previous budget can require manual review
  after upgrade. Trine trims outer whitespace in the text it sends to Codex. Saved checks
  and the commands the agent runs are unchanged.
- Back up the private data, check for active work and use the
  [safe restart procedure](../apps/server/deploy/README.md#run-the-agent-as-a-service-and-restart-it-safely). Old clients
  cannot manage tasks. Older agents do not advertise them. Keep identity, pairing and permission
  settings. Before downgrading, stop tasks and confirm native goals are clear. Never restore
  obsolete cursors, authorization records or the task ledger in isolation.
- The isolated Linux protocol suite has exercised Codex 0.177.4 and 0.178.0. Other versions use
  runtime capability detection. Offline goal mutations also require a verified native writer
  lock. If ownership cannot be confirmed, review the session manually. Command verification
  requires Bash and an operational local Codex sandbox.
