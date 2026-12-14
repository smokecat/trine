# Offline review of protected reception

This tool is for the experimental v7 relay and its separate receiver. Ordinary
v6 installations have no such ledgers. Keep those installations on v6 and use
[recovery isolation](../apps/server/deploy/README.md#recovery-isolation).
Provisioning a machine for this experiment would disconnect ordinary sessions.

## Before inspecting

Stop writers and isolate the affected machine outside the restore domain.
Keep the original files untouched. Preserve the independently managed witness
and the last trusted report fingerprint separately from any backups being
examined. Use a private terminal on the owner's machine. Use trusted, complete
standalone SQLite snapshots, e.g. made with SQLite's backup API or VACUUM INTO.
A copy of a database with a missing WAL can silently lose changes.

Use two separate owner-only directories (0700). Put single-link files (0600)
named `relay.sqlite`, `receiver.sqlite` and `witness.sqlite` in the snapshot
directory. No sidecars are allowed. Each database is limited to 256 MiB and is
read into memory. Keep the second directory exclusively for review history.
The operating system account is the local authority. Never accept arbitrary
uploaded databases, review paths or keys from a paired client.

## Inspect and record

From the repository root, run the command with the existing witness slot UUID.
Supply the SHA-256 fingerprint from the independent checkpoint, or `-` when
unavailable. Neither operation needs a running server, model or network access.

```sh
bun apps/agent/src/review-recovery.ts "$snapshots" "$slot" "$pin" "$history"
bun apps/agent/src/review-recovery.ts "$snapshots" "$slot" "$pin" "$history" "$attempt" "$revision" reviewed
```

The first command reads only. In the second command use the attempt and
top-level revision from the report. Choose `reviewed` to record a judgment or
`stop-followup` to stop tracking that attempt. Read again after every decision.
The command appends a private file to the history directory, binding the action,
source and time to the evidence and previous record. Save the history across
pairing changes. Only one writer can claim each next record. Partial writes
or a broken chain require offline inspection. Restoring or deleting the entire
history or its tail can hide decisions. Protect it independently.

The report compares the original cut, ordered sealed pages, verdict, inbox,
registration coordinates and receipt. Attempt IDs include the machine, pairing,
machine signer, sender, scope, sequence and encrypted frame. A repeated business
ID never combines attempts. A sender or relay coordinate alone cannot prove
ownership. Treat all identifiers as private. A mismatch can reflect a normal
advance, interrupted commit or rollback. A match establishes equality with the
supplied checkpoint only. Never manufacture a baseline from suspect copies.

- `gaps` lists missing or conflicting evidence. `unmatched` counts extra
  registrations, inbox entries and queue rows without an associated frame.
  Damaged manifests, invalid signatures or unreadable files stop inspection.
- `senderPending` lists attempts retained in supplied sender journals.
  Optionally provide `senders.json` (up to 32 MiB), an array of objects with
  `device`, `agentKey`, `boxKey`, `signer` and `value`. Use the independently
  pinned device ID, machine and device public box keys, device public signing
  key and the original signed SenderJournal KV string. Never export secret keys.
  Missing journals or empty lists cannot establish complete coverage.
- `effect` defaults to `unknown`. Optional `observations.json` (up to 1 MiB)
  accepts an array of objects containing `attempt`, `result` (unknown, observed
  or conflict), and `evidence` (a lowercase SHA-256 reference to a private
  evidence record). Only supply observations independently linked to the exact
  attempt. Never hash short message text as evidence. These are operator
  observations. The tool cannot certify native execution or external effects.
- Changed evidence reopens follow-up conservatively across the snapshot.
  Review history is retained. Every report stays held, including matching
  receipts and reviewed attempts. There is no replay, repair, approval,
  dispatch, downgrade or retry operation.

### Invalid local state (#10)

On invalid UTF-8, JSON, schema or cursor keys, the agent leaves the original in
place and attempts an exclusive 0600 copy named `state.json.corrupt-<sha256>`.
Repeated starts with the same bytes do not overwrite a copy. Keep these files
private. A missing file, wrong machine or unsupported version also stops startup.
A copy cannot prove which commands ran. Never restore permissions or replay
cursors from transcripts or the preferences backup.

For an ordinary v1 agent, a quiet shutdown can leave a separate, one-use
checkpoint. See [offline repair](../README.md#configuration-and-data). Before
confirming, stop automatic restarts, check the original installation and
compare each sender's outstanding inputs against the relay queue and independent
evidence of execution. Include withdrawals and pending approvals. If a result
is unknown or a snapshot might have been restored, cancel and keep both ends
isolated. The v7 report cannot establish coverage for v1 sessions.

On a confirmed repair, the agent keeps a private copy of the damaged bytes,
restores the checkpoint's exact per-sender cursors and rewind points, restricts
session permissions and leaves reconnection to the owner. The new checkpoint
format does not make previous installations or unclean exits recoverable.
