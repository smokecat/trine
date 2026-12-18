# Native Super Agent engine profiles

The optional `TRINE_SUPER_NATIVE` registration lets paired clients send a
complete request to a native controller. It can reply directly, ask a
question, or request a Trine tool. The agent enforces the current grant
before dispatch. After a tool returns, the controller receives its receipt
and can decide how to proceed. A reply cannot certify a write or a passing
[long task](LONG_TASKS.md).

**Version 2 grants default to full engine access.** With a full-access
request, both the controller and its workers can run local commands,
read or change files outside a project, contact network services and
use credentials available to the agent's OS account. The rules for Trine
tools and their confirmation prompts apply only to those tools. A native
command can reach the same files or services directly. History filtering,
profile separation and project selection provide no OS sandbox.

Set `"engineAccess": "restricted"` in the machine grant to disable full
access. Version 1 grants keep their existing restrictions. A client must
request full engine access and automatic Trine execution together. Older
requests without an engine access setting stay restricted. Changing a
grant or stopping work cannot undo external effects or recall data.

## Full access runs as the service account

A full-access controller or worker is an ordinary CLI process of the
agent's OS account. It is equivalent to an ordinary Trine session in its
most permissive mode. Trine gives it no separate HOME and writes no login
or engine configuration for it.

- **Environment.** The agent's own environment with the real `HOME`.
  Variables starting with `TRINE_` are removed and `TRINE_HOME` is set to
  this agent's home. When the grant pins an engine account with
  `cliAccounts`, the provider credentials `ANTHROPIC_API_KEY`,
  `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_BASE_URL`, `CLAUDE_CODE_OAUTH_TOKEN`,
  `OPENAI_API_KEY`, `CODEX_API_KEY`, `GEMINI_API_KEY` and `GOOGLE_API_KEY`
  are removed so they cannot replace the pinned account. Without a pin
  they pass through and can select a different account or billing route.
- **Login.** The ordinary CLI login, renewed by the CLI as usual. With a
  pin Trine checks the account identity before sending and again before
  accepting a result. A token that expires and is renewed during a long
  turn is fine. A changed account is not.
- **Configuration.** Global and project rule files (`AGENTS.md`,
  `CLAUDE.md`), skills, MCP servers, plugins and hooks load as they do in
  a terminal. A hook or MCP server of the account therefore runs inside
  these turns and can see their prompts. `~/.ssh` and the SSH agent are
  those of the account.
- **Still switched off.** Automatic memory writing (Codex `memories`,
  `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`), CLI self-update, Codex native
  goals, code mode and subagents, and Claude's delegation and scheduling
  tools (`Agent`, `Task`, teams, cron, workflows, monitors, wakeups).
  Parallel work goes through `collaborate`. The controller is also told
  not to restart or stop the agent from its own shell, which would wait
  for the turn that issued it.
- **Working directory.** The bound project's local directory, verified
  against the recorded identity. Otherwise a directory per task group
  under the grant's `workdir`, default
  `~/.local/share/trine-super/workspace`, with a subdirectory per worker.
  These are created with mode 0700 and never removed by Trine.
- **Tolerance.** A transient engine error is logged as progress. An
  unexpected native permission request is declined and the turn
  continues. A Claude result that reports a denied tool is still
  accepted. Restricted turns stop in all three cases.
- **History.** The native thread lands in the account's ordinary CLI
  history. This agent hides it from its own session surfaces. See
  [Storage](NATIVE_SUPER_AGENT.md#storage-verification-and-rollback).

**Upgrade.** Earlier versions ran full access in a generated HOME
(`super-native/engines/<engine>-full` or `<engine>-full-cli`) with a
separate or copied login and without the account's rules, skills, MCP
servers or SSH configuration. Those directories are no longer used. A
dedicated login that existed only there is not consulted. Make sure the
account's ordinary CLI is signed in to the intended subscription before
upgrading. Review the account's hooks, MCP servers and rule files, since
they now apply. Remove the old directories once nothing in them is needed.
To keep the previous containment set `"engineAccess": "restricted"`.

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
selects version 2, full engine access and autonomous execution, and allows
optional parallel workers. It has
no local roots, SSH hosts or long tasks. For a mixed setup, remove an
engine's fingerprint to use its dedicated profile. Explicit fingerprints
in an automatic workspace must match its registration.

| Engine | Ordinary file | What an isolated (restricted) process receives |
| --- | --- | --- |
| Codex | `$CODEX_HOME/auth.json`, default `~/.codex/auth.json` | ChatGPT access JWT and workspace ID via private app-server stdio. Requires experimental `chatgptAuthTokens` and a matching account ID in the usage response. |
| Claude | `$CLAUDE_CONFIG_DIR/.credentials.json`, default `~/.claude/.credentials.json` | Pro or Max access token in the SDK child's [OAuth environment variable](https://code.claude.com/docs/en/env-vars). |
| Antigravity | `~/.gemini/antigravity-cli/antigravity-oauth-token` on Linux | Consumer email, access token and expiry in a private 0600 file for the call. The child runs with session D-Bus disabled. |

Use canonical paths and single-link private files owned by the agent user
(maximum 128 KiB). API keys, keychain-only credentials and unsupported
formats cannot be reused. Use a dedicated profile in those cases.
The binding covers Codex workspace and login owner when present, Claude
account and organization, or the normalized Antigravity email. Trine
trusts the local CLI and file owner for this metadata. Only the access
token and required fields reach the isolated engine. No ordinary refresh
token, settings, MCP definitions, hooks or history are copied.
A full-access process receives nothing from this table. It uses the
ordinary login in place and Trine only compares the account identity with
the fingerprint. The Claude credentials file may carry other top-level
entries, such as MCP sign-ins. Trine ignores them.

Each call rereads the ordinary login. Near expiry the agent asks the
ordinary Codex account service, Claude usage tracker or agy quota probe to
refresh once. Concurrent callers share that probe. It may contact the
provider and update the ordinary login through the usual CLI. If the file
still shows an expired login, renew it in the ordinary CLI. Trine rechecks
identity before sending and before accepting a result. A missing login or
account mismatch blocks use without a fallback or automatic prompt replay.
An in-flight request can still incur charges. Under full access the same
refresh probe runs near expiry, but a login that still looks expired does
not block the call. The CLI renews it itself, and only the account
identity is compared before and after.

Reused restricted profiles live under `super-native/engines/<engine>-cli/`.
The agent separates them by account fingerprint and invocation scope.
A forced shutdown may leave an agy access-token file there. A conflicting
file blocks reuse. Stop the affected worker and inspect the profile before
removing that temporary file. Keep the profiles out of shared trees and
backups accessible to others. To change accounts or return to dedicated
mode, drain work and replace the grant. The changed binding requires a
controller switch and starts a fresh thread. Shared project records remain
available under the machine grant.

## Dedicated profiles

Dedicated profiles serve **restricted** access. With no `cliAccounts`
field, restricted turns keep their dedicated logins and each engine uses
its own HOME. Full access always uses the service account's ordinary HOME
and login, whether or not `cliAccounts` is set. The following paths are
relative to the agent's effective state directory (`--home`, then
`TRINE_HOME`, then `~/.trine`).

| Grant engine | Restricted HOME | CLI profile |
| --- | --- | --- |
| `codex` | `super-native/engines/codex` | `CODEX_HOME=$HOME/.codex` |
| `claude` | `super-native/engines/claude` | `CLAUDE_CONFIG_DIR=$HOME/.claude` |
| `gemini` | `super-native/engines/gemini` | `$HOME/.gemini` |

Switching between restricted and full access never copies a login or a
native thread. A data source CLI may require its own login or explicit
account selection in the private environment.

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
   absent. Trine writes private tool-deny settings to
   `.gemini/antigravity-cli/settings.json` and a PreToolUse deny hook to
   `.gemini/config/hooks.json`. agy creates an empty
   `config/mcp_config.json` on its own. An empty file or one with no
   servers is accepted. Any other conflict blocks invocation and preserves
   the conflicting file. Review any CLI-generated policy in a private
   terminal before enabling a profile. Never link a normal profile or
   reuse its history. Keep project roots away from the entire agent home.
4. Test with synthetic material and a disposable project before sharing
   source. Leave profiles disabled until the owner approves the account,
   disclosure, tool restrictions and potential charges. Approve separate
   engines for collaboration only when each provider may receive the
   assigned material. A worker's reply can reach the controller provider.

## Capabilities and limits

| Engine | Full | Restricted | Effort and metering |
| --- | --- | --- | --- |
| Codex | `danger-full-access` sandbox and `never` approvals at thread and turn level. Native commands and file changes can run immediately. Loads the account's `AGENTS.md`, skills, hooks, apps, plugins and MCP servers. | Read-only sandbox, command networking disabled, manual approval policy. Trine disables shell, patches and web search and rejects native escalation. | Checks the selected effort against the catalog and response. Reports observed per-turn token usage and subscription windows when available. No dollar amount. |
| Claude Code | `bypassPermissions` and the Claude Code tool preset including Bash, with user, project and local settings, MCP servers and plugins. Trine excludes native delegation and scheduling tools. | Plan mode, empty tool set and permission bypass disabled. | Checks requested effort against the SDK catalog. An observed downgrade blocks the answer. Missing effective effort is shown as unverified. Reports input, output and cache tokens and SDK cost deltas when known. |
| Antigravity | Separate agy process with `--dangerously-skip-permissions`. ACP reports `default` even with this flag. If the account's settings start a session in another mode, Trine switches it to `default` first. | ACP plan mode with local deny settings and hook. | Uses ACP model and thought-level settings. Unsupported settings or incomplete turns block the request. No reliable per-call token or cost figure. |

Native tool start events record observed names only. They cannot prove
completion or identify every side effect. A CLI can execute before its
first event arrives. Unexpected permission requests are declined in both
modes. A restricted turn then stops. A full-access turn continues, because
a hook or MCP server of the account can raise such a request on its own.
Supported interactive questions are sent to a paired device.

### Diagnosing repeated prompts in native chat

The composer shows where the next request's permission came from.
Changing it leaves running groups unchanged. Check the group, run ID,
worker mode and receipt before retrying. The timeline keeps approval
records. Only a pending ticket can accept a decision. The short ticket ID
helps identify the same prompt across devices. A controller can show
several matching rules on one ticket. Older agents and previews near the
size limit can omit the explanation.

A completed call replayed with its original ID and arguments in the same
run can return its recorded receipt. Writes and delegations also check
their operation fingerprint within the same recovery lineage. A fresh
read can return different data even with identical arguments. A new
request, changed scope or new read ID must not inherit a previous approval.

- A restored draft or changed grant starts at read-only. A previous
  request can also carry a narrower choice into the next composer. Full
  requires both a matching machine ceiling and an autonomous Trine request.
  A worker inherits the request's native mode unless explicitly restricted.
- A Trine approval is per operation. The machine's `confirm` rules still
  apply. `source_read` counts as remote even for local exports and also
  honors read and workspace reader rules. Separate pages can prompt again.
  `long_accept` always requires approval. Interruption before dispatch can
  require a fresh decision on recovery. Reconcile uncertain writes first.
- A controller's question requests information. It cannot authorize tools.
  Workers cannot ask the user directly. In a restricted turn, unexpected
  native permission requests and conflicting settings stop execution.
  Inspect the engine receipt and profile before resuming. Repeatedly
  approving Trine calls cannot resolve a native settings mismatch.

### Provider checks

The Codex CLI must support `debug models --bundled`, the
`model_catalog_json` override and the feature switches in
`native-engine-profile.ts`. Each invocation builds a temporary catalog
offline from the installed CLI. It disables model-supplied code mode
and native subagents, which can otherwise persist even when their CLI
switches are off. Native Goals and automatic memories stay disabled in
both modes. Apps, plugins, hooks and project rule files are disabled for
restricted access and follow the account's configuration for full access.
The catalog is written to a private directory under `super-native/tmp`,
so the agent needs no `TMPDIR`.
Use a model listed in this catalog. If Trine cannot prepare
the catalog or verify the selected model, the invocation stops.

Codex and Antigravity check the acknowledged permissions, model and
effort before sending the prompt. They reject a conflicting update even
if a later update restores the requested settings. With the default
model, the engine resolves the selection on each new or resumed connection.
Trine checks that selection for the duration of the turn. Codex also
requires a matching turn receipt. Codex input forms in the
active turn go through Trine's paired question flow. Secret fields,
auto-resolving requests and external MCP forms are unsupported. An answer
cannot grant permission to execute a tool. A restricted Claude turn runs
in safe mode with strict MCP configuration and no user or project settings
sources. Trine rejects conflicting startup or status events, external
plugins, MCP servers and model changes. Bundled Claude plugins can appear
even in safe mode. A full-access Claude turn loads user, project and
local settings and accepts the MCP servers and plugins they define. Trine
still checks its working directory, permission mode and model.
Full-access results require a matching startup report with Bash
available. Both modes require an SDK result carrying the active prompt's
`user_message_uuid` and session ID.
An older CLI without this correlation field cannot serve as a controller.
Ordinary sessions keep their existing compatibility behavior.

Trine starts a fresh engine process per invocation and resumes the
private native thread within its bound topic and project when eligible.
Before the first prompt of a thread is sent, its ID is appended to
`super-native/internal-sessions.jsonl` and synced. If that write fails,
nothing is sent. The ordinary session list and every per-session entry
point of this agent then ignore the thread. A full-access thread still
exists in the account's ordinary CLI history.
Restricted controller working directories use a digest of the conversation
scope. Version 2 chat includes the request identifier in that scope.
Independent restricted workers get new working directories. Full access
uses the directories described above. The selected
engine can receive the user request, authorized tool
descriptions, receipts, prior context and answers. A collaboration
assignment starts a new thread and receives the assignment text.
Provider traffic leaves the browser-to-agent encryption boundary. The
CLIs need network access to their providers and may store plaintext
history and metadata under the profile. Keep these files, credentials
and the local SQLite state private.

The restricted profiles isolate configuration and history from ordinary
sessions. They rely on a trusted host, CLI and account configuration. CLI
switches, hooks and event checks cannot contain a compromised process,
undo a network request or enforce provider-side billing. Install no
external hooks, plugins or tools in them. Validate tool restrictions after
CLI updates. Full access has no such isolation: it shares the account's
configuration, credentials and history with ordinary sessions.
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

Tests never use the real account. Without an injected host environment a
full-access engine resolves to a simulated home below the test's agent
home with a minimal environment, and a test that passes the real home
directory fails.

Run `bun test ./apps/agent/src/super-agent/native-engine.test.ts` for
synthetic app-server, ACP and SDK tests, and
`native-engine-host.test.ts` in the same directory for the full-access
environment, working directories and login checks. To additionally exercise a local
Codex binary, set `TRINE_TEST_CODEX_BIN` to its absolute path for that
test file. These optional tests use temporary profiles and a loopback fake
Responses server. They require local listening and subprocess I/O. The tests
cover restricted tools, full-access writes to a temporary file outside
the working directory, native questions, replies, token receipts and thread reuse.
Live subscriptions, real quota, external SSH and device behavior require
separate authorized verification.
