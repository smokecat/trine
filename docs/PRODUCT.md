# Product direction

[简体中文](PRODUCT.zh-CN.md) · [Current capabilities](../README.md) · [Contributing](../CONTRIBUTING.md)

Trine helps one developer continue coding agent sessions across devices.
The engines run on machines the developer controls. Paired browsers exchange
end-to-end encrypted session content with the agent through a self-hosted relay.

A useful test for a proposal is whether it helps someone check what an agent did,
make an informed decision, or continue work from another device. This applies to
changes proposed by maintainers as well as community contributions.

[Long-running Codex tasks](LONG_TASKS.md) extend an ordinary session on one machine.
The owner chooses its authority, limits and acceptance checks. Native goals drive the work
and the local agent verifies the result. Closing a paired browser leaves the work running.

## What belongs where?

| Scope | What belongs here | Examples |
| --- | --- | --- |
| Core | Guarantees every session can rely on | Pairing, encryption, approvals, reconnect and replay, accurate session state |
| Built-in features | Common tasks that benefit from integration on phones and desktops | Session search, attachments, notifications, model selection |
| Extensions and external tools | Workflows tied to a project, vendor or personal setup | An issue tracker panel, prompt templates for one team, desktop launchers |
| Outside current scope | Products with a different trust model or primary purpose | Shared multi-tenant hosting, a remote shell or full IDE, model gateways and billing, general workflow orchestration |

Each ordinary session keeps its engine. Super Agent shares local messages across paired clients by default and can be disabled per machine. Execution is an opt-in
exception for one owner coordinating separate tasks across engines on one
machine. It must preserve ordinary session history and defaults. The [single-device text pilot](SUPER_AGENT_PILOT.md) requires explicit local registration and approval for each paid request. The [offline development team](SUPER_AGENT_DEVELOPMENT.md#offline-cli-registration)
requires explicit machine registration. [Subscription text collaboration](SUPER_AGENT_SUBSCRIPTIONS.md) requires a trusted host adapter and supports either two manual approvals or automatic text dispatch for all paired clients. In automatic mode all paired devices can access configured resources, submit registered source and manage automation. The Linux native host can also prepare a reviewed, independently tested patch for a registered project. Switching engines mid-session,
dispatching work across machines and executing third-party JavaScript in the
paired browser remain outside scope. See [security](../SECURITY.md),
[extensions](EXTENSIONS.md) and [design decisions](DECISIONS.md).

The opt-in [native Super Agent](NATIVE_SUPER_AGENT.md) can start a new
controller session after a switch, route new requests across registered
engines in a long conversation, use shared project memory,
read authorized local and SSH trees and delegate work on this machine.
It keeps ordinary sessions and existing workspace history separate.

## Principles

1. **Protect private data and authority.** Preserve pairing, encryption, explicit
   permission checks and replay protection. Never infer elevated privileges from history.
2. **Protect existing sessions.** Prefer recovery and compatibility over extra
   features. A failing optional service must leave messaging and approvals usable.
3. **Respect native engines.** Preserve CLI interoperability and engine settings.
   Show unavailable data as unknown and identify estimates.
4. **Keep defaults simple.** Keep frequent tasks easy on a phone. Every setting
   adds choices, upgrade paths and tests, even when disabled by default.
5. **Solve a recurring problem.** Explain who encounters it and when. A single
   report can establish a serious accessibility, safety or data-loss problem.
6. **Reuse existing capabilities.** Try current behavior, configuration and
   extension points first. Add interfaces for demonstrated use cases.
7. **Keep the owner in control.** Preserve explicit preferences across upgrades.
   Disclose new data flows and costs before opt-in. Make automation easy to stop.
8. **Budget for upkeep.** Consider dependencies, platform support, migrations,
   documentation and regression tests over the lifetime of the feature.

## How we evaluate a request

First check product fit and the [trust model](../SECURITY.md). If a proposal
weakens a guarantee, revise the design before implementation. Next look for the
smallest solution that fits the workflow, including an existing setting, CLI
command or [extension](EXTENSIONS.md).

For a new built-in option, explain why users need different behavior, who owns
the choice (device, machine, session or relay), what wins when settings conflict
and what existing users see after upgrading. Weigh the benefit against ongoing
support costs. A useful local customization can stay in a fork.

For example, a request to preselect one gateway's model may already be covered
by the custom model list. A request to see a project's issues fits an extension
panel. A saved model silently changing after an upgrade is a core regression.
These decisions depend on the problem, even when all three proposals involve
a new control in the UI.

See [how to propose a change](../CONTRIBUTING.md#before-you-start) before
building a feature. Examples here illustrate scope and carry no delivery dates.
