# Subscription text collaboration

This opt-in integration lets one paired device submit a text task for local
review. A trusted operator must supply a `SubscriptionHost`. This repository
does not ship a general-purpose online CLI adapter. Setting an environment
variable alone cannot send a request. The ordinary agent, offline team and
single-provider text pilot do not acquire subscription access on upgrade.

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
from enabling the workspace on the designated device. Both endpoints must
negotiate `subscriptionText`. Old clients cannot open the workspace.
Re-pairing invalidates access.

## Send a task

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

The operator must check the provider, signed-in identity, current quota,
tool restrictions and absence of API fallback on every call. Enforce these
checks at the actual invocation, disable retries and prevent inherited
credentials, tools, hooks and unrelated session data from entering the
request. Honor cancellation and deadlines. An unknown quota or an
unverifiable identity must block dispatch. Trine relies on the host for
these guarantees. A login status alone cannot establish them.

Requests consume subscription allowance. Provider-side overage settings
may permit additional charges. There is no monetary cap or verified usage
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
