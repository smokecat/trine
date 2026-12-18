# Delegating a native Super Agent task to Codex

A native controller can register a project task, start a [Codex long
task](LONG_TASKS.md) in the project's local workspace and inspect its
progress and evidence. The long task has its own session and can keep
working while the controller is idle or the browser is offline.

## Decide which authority to grant

Leave `longTasks` out of the private `TRINE_SUPER_NATIVE` registration
to keep controller dispatch to the long-task service off. Adding it lets
**every paired device**, including future pairings, request work that
uses the machine's ordinary Codex login. The ordinary account and the
[controller's private profile](NATIVE_ENGINES.md) can have different
identities, quotas and billing arrangements. Check both before enabling
delegation. No local CLI control switch is required.

Use an enabled Codex engine with native Goal support, a trusted project
directory and a working long-task ledger. The project must bind a local
workspace, either under an authorized `roots` alias or, with a
full-access grant, as a
[directory of this machine](NATIVE_SUPER_AGENT.md#binding-a-project-to-a-directory-of-this-machine).
A long task on such a directory can only be started from a request that
itself runs with full access. Once started it keeps running while the
machine grant allows full access, the directory is still the recorded
one and the other conditions below hold. An SSH workspace grants
no execution on the remote machine. An unavailable worker leaves the
project task registered. A controller using another engine can request
Codex delegation when this grant is present. The grant is separate from
the list of engines selected for parallel text collaboration.

Merge these fields into the registration to cap each delegated goal at
30 minutes and 50,000 native goal tokens and keep explicit confirmation
for writes, remote reads and delegation. Preserve any additional rules
you already require.

```json
{
  "longTasks": { "maxMinutes": 30, "tokenBudget": 50000 },
  "confirm": ["write", "remote", "delegate"]
}
```

- The allowed range is 1–43,200 minutes and 1–100,000,000 goal tokens.
  Omitted request values take the lower of these ceilings and the
  [long-task defaults](LONG_TASKS.md#limits-and-interruptions). A request
  exceeding a ceiling fails. Pauses and offline time count toward the
  deadline. Restart and quota recovery default to off.
- The ceilings apply per goal. Separate goals, the controller, text
  workers, retries, cached context and final calls can consume additional
  quota. A native turn can exceed the remaining token target. Set provider
  limits separately.
- The default worker mode is `workspace-unattended`. It can modify the
  workspace and declines escalation. `read-only` selects a read-only
  worker sandbox. Any escalation prompts go through the ordinary Codex
  session. The controller cannot request full access or automatic review
  for a delegation. A read-only controller request can inspect the task
  and cannot dispatch, edit, accept or stop it.
- Machine confirmation rules still apply in automatic mode. Removing
  `delegate` can permit unattended dispatch unless the action has its
  own rule. Review the target, objective, constraints, model, permission
  mode, time, usage and checks in the approval preview. Reject any
  unexpected transfer. A change to the preview invalidates the decision.
  The `long_accept` tool always needs an explicit human decision.

## Follow a task from registration to evidence

1. Select or create the project in the intended topic. Ask the controller
   to register the goal. Check its project task ID and revision. A chat
   answer and a project entry provide no evidence of execution.
2. Request delegation with the desired checks and limits. For example,
   in an empty disposable workspace ask for a small file with agreed
   bytes and supply an independently computed SHA-256 for the file check.
   A command check runs in the verifier sandbox and may modify a writable
   project. Use trusted repeatable checks and review any proposed by the
   model. Instructions embedded in source material have no authority.
3. Read the linked long-task ID, session, status and reason. The current
   topic and project show the latest 40 delegations. Open the ordinary
   long-task panel to inspect the full record, respond to session prompts
   or take control from another paired device. A registered task revision
   maps to one delegation. Repeating the same start returns its current
   state. Changed parameters need review.
4. Inspect each check's outcome, output and changes. Once the native goal
   reports completion, Trine waits for the session to settle and runs
   independent checks. A failure can return bounded diagnostics to the
   same goal for repair within its limits. Only `passed` records a successful
   independent verification. With no checks, `review` waits for a human
   and `accepted` records a manual decision. A project note, controller
   review or model statement cannot establish either verdict.

| Controller tool | Operation |
| --- | --- |
| `long_start` | Takes `taskId`, `taskRevision` and optional long-task settings. Uses the registered objective and a new Codex session. |
| `long_list`, `long_status` | Read recent attempts or inspect one long-task `id` with progress, usage, retry and verification evidence. |
| `long_pause`, `long_resume` | Use the current long-task `id` and `revision`. Refresh stale decisions before acting. |
| `long_edit` | Takes the same pair and `text` to append constraints to a paused task. Resume separately. |
| `long_cancel` | Ends the task and asks the service to clear its native goal. Check for an unconfirmed stop. |
| `long_accept` | Requests human acceptance of an unchecked task in `review` at the displayed revision. |

## Recover safely

- **Lost receipt or reconnect.** Refresh the task by ID. Both paired
  devices see the same long-task ledger. An `unconfirmed` attempt, a
  missing ledger or an outstanding stop needs reconciliation against the
  session and work already done. Preserve its binding and avoid creating
  a second goal. A timeout does not establish failure.
- **Blocked, limited or conflicting.** Read the reason before resuming.
  Check quota, deadline, other writers, workspace identity and outstanding
  approvals. The service rejects overlapping held workspaces when a
  delegation could conflict with a writer. Use separate workspaces or
  resolve the existing task first. A changed goal, permission, budget or
  set of checks can require review and explicit continuation from the
  ordinary panel.
- **Cancellation or a changed request.** Cancelling a controller run
  leaves previously submitted goals independent. Pause or cancel each
  goal separately. Confirm it stopped before changing the underlying
  project, workspace or task revision. Prior writes remain on disk.
- **Revocation or shutdown.** The service checks the initiating pairing,
  active registration, project binding and limits while running and on
  recovery. Removing the pairing, disabling Super Agent or losing the
  grant blocks autonomous continuation when detected. Check that the
  native goal has paused. If the controller is unavailable, use the
  ordinary panel to inspect or stop the task. A paired user can explicitly
  assume responsibility there under ordinary session permissions.
  Disabling a feature cannot withdraw data already delivered.

## Data and rollback

The selected controller provider may receive task identifiers, status,
usage, progress, the last 2,000 characters of a report and recent
diagnostics from up to two verification attempts, limited to the final
400 characters per check. The Codex worker receives the registered
objective, constraints and check descriptions and can read project data
within its permissions. Keep secrets out of source, tasks, diagnostics
and generated output. Browser-to-agent encryption ends at the agent.
Provider traffic, local transcripts and backups need separate protection.

The private `super-native` database records the originating run and tool
call, project and topic, registered task revision, local directory, task
specification, delegation ID and session binding. The existing
`long-tasks.sqlite` ledger remains authoritative for progress, ownership,
verification and terminal state. These stores and the session history can
contain plaintext. Keep a consistent backup with the agent identity,
settings, replay state, project data, SQLite sidecars and any fault
markers. Follow the [long-task recovery guidance](LONG_TASKS.md) before
changing versions. Resolve uncertain operations, stop goals and confirm
clearance before disabling the grant or rolling back. Keep earlier
snapshots isolated from live writers.

Run `bun test ./apps/agent/src/super-agent/native-delegation.test.ts`
for the synthetic integration scenarios. They exercise real project,
routing and verification paths with temporary files and a simulated
Codex process. Production accounts, live subscription limits, actual
device delivery and command sandbox availability require separate
qualification.
