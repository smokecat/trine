# Contributing

Trine is maintainer-led. Community reports, extensions and focused patches
are welcome. Maintainers decide product scope, architecture and releases.
Please discuss the work respectfully and keep feedback focused on the change.

## Before you start

Read the [product principles and scope](docs/PRODUCT.md). You can submit a
small, clear bug fix, documentation correction or test improvement directly.
For security vulnerabilities, use [private reporting](SECURITY.md).

For a feature, setting, default change, dependency, external service, migration,
protocol or permission change, or substantial UI or architecture work, open
an issue first. **Wait for maintainer agreement on scope and who will implement
it before investing in a PR.** A feature request can start with a problem,
who encounters it, a workaround and what success would look like. No design
document is required. Use a design proposal for changes that need agreement
on trade-offs, compatibility or trust boundaries.

### How issues are handled

| Label | Meaning |
| --- | --- |
| `needs-triage` | Awaiting initial review |
| `needs-info` | More context or a reproduction is needed |
| `needs-design` | The approach or acceptance criteria are still open |
| `accepted` | The problem and scope are accepted. Design, ownership and timing may still be open. |
| `help wanted` | Community implementation is welcome. Comment to coordinate before starting. |
| `maintainer-led` | A maintainer will lead implementation. Reproductions and test cases are welcome. |
| `extension-candidate` | Consider an [extension](docs/EXTENSIONS.md) or external integration |
| `deferred` | No current implementation plan |
| `out-of-scope` | Outside the current product boundaries |

For example, an issue can be both `accepted` and `maintainer-led`. Agreement
on a need carries no delivery date or guarantee that a particular patch will
merge. We welcome custom forks. Compatibility with fork-only data formats
is the fork maintainer's responsibility. Credit prior work and link relevant
proposals or patches when building on them.

## Development setup

Use Bun 1.3.11 and `bun install --frozen-lockfile`. Follow the local setup in
[README.md](README.md). There is no required paid account for running tests.
Changes to dependencies must update `bun.lock` using Bun.

Before submitting:

```bash
bun run typecheck
bun test
bun run build
```

Keep tests that exercise protocol behavior, permission boundaries, reconnects,
replay handling and rendering. Avoid assertions that merely mirror implementation
text. New fixtures must be synthetic: no real conversations, request IDs, user
paths, credentials, pairing payloads or production hostnames.

## Product design

UI changes follow [the product design system](docs/DESIGN.md), including semantic
tokens, adaptive navigation, component states and accessibility checks.

## Repository layout

See [docs/STRUCTURE.md](docs/STRUCTURE.md). Shared protocol changes belong in
`packages/core` and should include compatibility considerations for agent/server/web.
The relay is single-owner; adding multi-tenancy would require a separate design.

Tests write temporary data and inject model calls. Do not change the test suite
to use a developer's real Claude configuration or make paid model requests.
The subagent fixture includes intentionally synthetic linked identifiers and
attachment records to preserve a parsing regression case.

## Pull requests

Keep one independently reviewable outcome per PR. A single feature can span
packages. Send unrelated fixes or new ideas discovered during review to a
separate issue or PR. Link the agreed scope when applicable.

As a rough guide, aim for under 300 changed lines. For 300–800 lines, explain
how to review the change. Above 800, consider splitting it into smaller steps
before coding. Treat generated files, lockfiles and fixtures separately. These
are review guidelines, with no automatic size cutoff.

Describe effects on existing defaults, saved preferences, mixed client/agent/relay
versions, data migration and rollback where relevant. Call out new permissions,
network requests and costs. List unverified scenarios, including device checks.

AI-assisted contributions are welcome. Review the entire diff, understand and
take responsibility for it, and report only checks you actually ran.

Explain the user-visible problem, what changed, and how you verified it. Include
screenshots for meaningful UI changes with private content removed. Use a concise
commit title such as `fix(web): preserve history ordering after reconnect`.

Do not commit environment files, state directories, logs or generated builds.
Run Gitleaks 8.30.1 before release:

```bash
gitleaks git --log-opts=--all --redact=100
```

The repository configuration allows only specific libsodium API symbol false
positives in its patch. Do not broadly exclude source files from secret scanning.

## Security and licensing

Use the private reporting channel in [SECURITY.md](SECURITY.md) for vulnerabilities.
Never attach live credentials or unredacted transcripts to an issue.

By submitting a contribution, you agree to license your original contribution
under the project's MIT license. Retain upstream notices and record copied/adapted
code in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md). Do not include code or
assets that you do not have permission to distribute.
