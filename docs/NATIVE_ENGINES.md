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
   Trine never imports ordinary CLI credentials into these profiles. It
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

Known quota exhaustion blocks new calls. Codex reads its dedicated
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
