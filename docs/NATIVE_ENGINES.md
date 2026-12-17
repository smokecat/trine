# Native Super Agent engine profiles

The optional `TRINE_SUPER_NATIVE` registration lets paired clients send a
complete request to a native controller. It can reply directly, ask a
question, or request a Trine tool. The agent enforces the current grant
before dispatch. After a tool returns, the controller receives its receipt
and can decide how to proceed. A reply cannot certify a write or a passing
[long task](LONG_TASKS.md).

## Prepare the machine

Use a private, single-owner Unix account. Review every pairing, the
registration, the CLI builds and the accounts that can incur costs.
`TRINE_ENGINES` controls which engines the machine permits. Configure the
executables with `TRINE_CODEX_BIN`, `TRINE_CLAUDE_BIN` or `TRINE_GEMINI_BIN`
as needed. The default names are `codex`, `claude` and `agy`. The controller
requires the selected executable on the machine.

## Reuse a local CLI login

An owner can bind the controller and its workers to existing subscription
logins without signing in a second time. Keep using the ordinary CLI to
sign in, renew or sign out. Trine only reads an engine's login for a grant
that selects reuse. Omitted engines keep their dedicated profiles.

- In an automatic subscription workspace, set `"cliAccounts": "subscriptions"`
  in the [native grant](NATIVE_SUPER_AGENT.md#machine-registration) to use
  the registered accounts for the listed engines. This is independent of
  the workspace's normal text dispatch and billing policy.
- For a local message workspace, run the following command as the service
  user with the agent's environment. List only the engines you intend to use.
  Review the JSON in a private terminal and save it as a new private grant.

```bash
bun apps/agent/src/super-agent/native-grant.ts codex claude gemini
```

The helper reads the selected files locally and prints a grant with
`cliAccounts` keyed by engine, containing SHA-256 identity fingerprints.
It starts no engines and enables nothing on its own. The generated grant
selects autonomous execution and allows optional parallel workers. It has
no local roots, SSH hosts or long tasks. For a mixed setup, remove an
engine's fingerprint to use its dedicated profile. Explicit fingerprints
in an automatic workspace must match its registration.

| Engine | Ordinary file | What the isolated process receives |
| --- | --- | --- |
| Codex | `$CODEX_HOME/auth.json`, default `~/.codex/auth.json` | ChatGPT access JWT and workspace ID via private app-server stdio. Requires experimental `chatgptAuthTokens` and a matching account ID in the usage response. |
| Claude | `$CLAUDE_CONFIG_DIR/.credentials.json`, default `~/.claude/.credentials.json` | Pro or Max access token in the restricted SDK child's [OAuth environment variable](https://code.claude.com/docs/en/env-vars). |
| Antigravity | `~/.gemini/antigravity-cli/antigravity-oauth-token` on Linux | Consumer email, access token and expiry in a private 0600 file for the call. The child runs with session D-Bus disabled. |

Use canonical paths and single-link private files owned by the agent user
(maximum 128 KiB). API keys, keychain-only credentials and unsupported
formats cannot be reused. Use a dedicated profile in those cases.
The binding covers Codex workspace and login owner when present, Claude
account and organization, or the normalized Antigravity email. Trine
trusts the local CLI and file owner for this metadata. Only the access
token and required fields reach the isolated engine. No ordinary refresh
token, settings, MCP definitions, hooks or history are copied.

Each call rereads the ordinary login. Near expiry the agent asks the
ordinary Codex account service, Claude usage tracker or agy quota probe to
refresh once. Concurrent callers share that probe. It may contact the
provider and update the ordinary login through the usual CLI. If the file
still shows an expired login, renew it in the ordinary CLI. Trine rechecks
identity before sending and before accepting a result. A missing login or
account mismatch blocks use without a fallback or automatic prompt replay.
An in-flight request can still incur charges.

Reused profiles live under `super-native/engines/<engine>-cli/` in the
agent home, separated by account fingerprint and topic/project or worker.
A forced shutdown may leave an agy access-token file there. A conflicting
file blocks reuse. Stop the affected worker and inspect the profile before
removing that temporary file. Keep the profiles out of shared trees and
backups accessible to others. To change accounts or return to dedicated
mode, drain work and replace the grant. The changed binding requires a
controller switch and starts a fresh thread. Shared project records remain
available under the machine grant.

## Dedicated profiles

With no `cliAccounts` field, existing setups keep their dedicated logins.
Each engine uses its own HOME. The following paths are relative to the
agent's effective state directory (`--home`, then `TRINE_HOME`, then
`~/.trine`).

| Grant engine | Private HOME | CLI profile |
| --- | --- | --- |
| `codex` | `super-native/engines/codex` | `CODEX_HOME=$HOME/.codex` |
| `claude` | `super-native/engines/claude` | `CLAUDE_CONFIG_DIR=$HOME/.claude` |
| `gemini` | `super-native/engines/gemini` | `$HOME/.gemini` |

1. Prepare each selected profile in a private terminal under the service
   account. Use `umask 077`, create its directory tree with mode 0700 and
   open a temporary shell with a clean environment. Set HOME and the
   profile variable from the table to absolute paths. Use a trusted PATH.
   Work outside repositories. Leave the profile's `work` directory empty.
2. Use the CLI's interactive sign-in in this shell. Verify the subscription,
   organization, selected model, data retention and overage policy.
   Trine leaves these dedicated profiles under operator control. It
   sets a minimal subprocess environment and does not forward API keys
   from the agent environment. A system keychain, managed policy or CLI
   can still share credentials across profiles. Verify the actual identity
   in each profile. Use separate OS accounts where that boundary matters.
3. Keep these profiles dedicated to Trine. Leave Codex `config.toml`,
   profile instruction files, workspace `.codex`, agy `config/mcp_config.json` and workspace `.agents`
   absent. On first use Trine writes private tool-deny settings to
   `.gemini/antigravity-cli/settings.json` and a PreToolUse deny hook to
   `.gemini/config/hooks.json`. A conflict blocks invocation and preserves
   the conflicting file. Review any CLI-generated policy in a private
   terminal before enabling a profile. Never link a normal profile or
   reuse its history. Keep project roots away from the entire agent home.
4. Test with synthetic material and a disposable project before sharing
   source. Leave profiles disabled until the owner approves the account,
   disclosure, tool restrictions and potential charges. Approve separate
   engines for collaboration only when each provider may receive the
   assigned material. A worker's reply can reach the controller provider.

## Capabilities and limits

| Engine | Execution boundary | Effort and metering |
| --- | --- | --- |
| Codex | Dedicated app-server with shell, native delegation, Goals, apps, plugins, web search and other tools disabled. Read-only sandbox, network disabled for sandboxed commands and manual approval policy. Trine rejects native escalation. | Uses the dedicated model catalog. A requested effort must be advertised and acknowledged. Reports observed per-turn token usage and subscription windows when available. No dollar amount. |
| Claude Code | Claude Agent SDK with an empty built-in tool set, strict MCP configuration, no user or project settings sources, no slash commands and no permission bypass. | Checks requested effort against the SDK model catalog. Choose an explicit model if the catalog has no default row. An observed downgrade blocks use of the answer. Missing effective effort is shown as unverified. Reports input, output and cache tokens from the result and SDK cost deltas when known. |
| Antigravity | agy ACP in plan mode with a separate worker, local deny settings and hook. Recognized interactive choice forms can be answered on a paired device. Native permission requests are declined. | Uses ACP model and thought-level settings. Unsupported settings or incomplete turns block the request. Context size gives no reliable per-call token or cost figure. |

The Codex CLI must support `debug models --bundled`, the
`model_catalog_json` override and the feature switches in
`native-engine-profile.ts`. Each invocation builds a temporary catalog
offline from the installed CLI. It disables model-supplied tools such as
code mode and native subagents, which can otherwise persist even when
their CLI switches are off. The original profiles remain unchanged.
Use a model listed in the restricted catalog. If Trine cannot prepare
the catalog or verify the selected model, the invocation stops.

Codex and Antigravity check the acknowledged permissions, model and
effort before sending the prompt. They reject a conflicting update even
if a later update restores the requested settings. With the default
model, the engine resolves the selection on each new or resumed connection.
Trine checks that selection for the duration of the turn. Codex also
requires a matching turn receipt. Codex input forms in the
active turn go through Trine's paired question flow. Secret fields,
auto-resolving requests and external MCP forms are unsupported. An answer
cannot grant permission to execute a tool. The Claude integration rejects conflicting
startup or status events, including unexpected permissions, native tools,
MCP servers or model changes. It requires an SDK result carrying the active prompt's `user_message_uuid` and session ID.
An older CLI without this correlation field cannot serve as a controller.
Ordinary sessions keep their existing compatibility behavior.

Trine starts a fresh engine process per invocation and resumes the
private native thread within its bound topic and project when eligible.
It does not publish these sessions to the ordinary session manager.
Controller working directories use a digest of the topic and project
scope. Independent workers get new working directories. The selected
engine can receive the user request, authorized tool
descriptions, receipts, prior context and answers. A collaboration
assignment starts a new thread and receives the assignment text.
Provider traffic leaves the browser-to-agent encryption boundary. The
CLIs need network access to their providers and may store plaintext
history and metadata under the profile. Keep these files, credentials
and the local SQLite state private.

The profiles isolate configuration and history from ordinary sessions.
They rely on a trusted host, CLI and account configuration. CLI switches,
hooks and event checks cannot contain a compromised process, undo a
network request or enforce provider-side billing. Install no external
hooks, plugins or tools. Validate tool restrictions after CLI updates.
The long-task service uses its own session, authorization, workspace,
verification and budget. Its Codex identity may differ from the
controller's. Check both.

Known quota exhaustion blocks new calls. Codex reads the selected
account windows. Claude can report limits during use. An engine can also
reject a call for quota. Entries without reset times expire after a minute.
Missing or stale data yields unknown quota. Unknown usage or cost remains
unpriced or unmetered. The controller checks its local budget between
calls. A single call, parallel work, native retries or missing usage can
exceed that token target. Configure provider limits separately.

## Recovery and qualification

On cancellation, interruption or lost confirmation, inspect the run
events, tool receipts and linked tasks before continuing. Already sent
prompts may still incur charges. A separately started long task needs
its own pause or stop. Before switching accounts, stop new dispatch,
reconcile outstanding activity and retire the old profile and its
bindings together. Do not point an existing profile at a new account
or roll back credentials, authorization or replay state in isolation.

Run `bun test ./apps/agent/src/super-agent/native-engine.test.ts` for
synthetic app-server, ACP and SDK tests. To additionally exercise a local
Codex binary, set `TRINE_TEST_CODEX_BIN` to its absolute path for that
test file. These optional tests use temporary profiles and a loopback fake
Responses server. They require local listening and subprocess I/O. The tests
cover restricted tools, native questions, reply, token receipt and thread reuse.
Live subscriptions, real quota, external SSH and device behavior require
separate authorized verification.
