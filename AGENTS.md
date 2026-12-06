# AGENTS.md

Codant is a swarm-based coding harness with a terminal client and a local daemon.

## Repository layout

- `packages/core` contains the runtime, swarm logic and tool isolation.
- `packages/api` contains the daemon, events and protocol.
- The CLI, UI and SDK consume the API. The VS Code extension lives in `packages/vscode`.

Keep dependencies directed from clients to the API to core. Preserve compatibility with existing sessions and configuration. Review protocol changes with every client that consumes them.

## Development and security

Use the Node version and pnpm package-manager version declared in the repository. Run the affected type checks, lints and tests before submission. Add a rendered terminal snapshot for changes to visible TUI behavior.

Keep user approval, tool isolation and model access separate. Use synthetic credentials and dedicated fixtures for tests. Do not place credentials, user history or machine-specific files in the repository. Native tests that could affect a host belong in a disposable environment.

See [CONTRIBUTING.md](CONTRIBUTING.md) for changes and [SECURITY.md](SECURITY.md) for reporting vulnerabilities.
