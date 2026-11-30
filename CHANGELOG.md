# Changelog

All notable changes to this project are documented in this file. The format is
based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

## [0.1.0] - 2026-11-30

### Added

- First release. `lspc` answers code-intelligence questions from real language servers: `definition`, `type-definition`, `implementation`, `references`, `hover`, `calls` (incoming and outgoing), `symbols`, `workspace-symbols`, and `diagnostics`, plus `servers`, `restart`, `stop`, `trust`, and `update` to manage them.
- Locations are `path:LINE:COL`, `path:LINE --symbol NAME`, or `path --symbol NAME`, with 1-based lines and columns counted in characters as they appear in the file. `path --symbol NAME` finds a declaration in the file, and falls back to the first use of NAME when the file only imports it.
- Output is plain text for an agent to read: paths relative to the current directory, one excerpt line per location, references grouped by file, and a `--limit` on every list. Errors go to stderr as `error: CODE: message` with a distinct exit code per kind of failure.
- `diagnostics` rereads the files from disk and waits for results newer than the edit, using pull diagnostics where the server supports them and push diagnostics otherwise. Workspace-wide queries wait for a server's indexing progress and say so when results may be incomplete.
- A per-user background daemon keeps language servers warm across commands. It starts on first use, talks over a named pipe or Unix socket (never TCP), replaces itself after a version change, and exits after 30 idle minutes. Servers start lazily per project root, restart after a crash up to a limit, and are retried after a pause when they keep failing.
- A built-in catalog of 45 language servers with root detection, alternatives per language, and install hints; LSPC never downloads a server. Configuration in `~/.lspc/config.json` and per project in `.lspc.json` uses the same fields as Claude Code's `.lsp.json`. A project file takes effect only after `lspc trust`, and editing it withdraws that trust.
- The bundled `lspc` skill tells an agent when and how to use the command.
- Installer, uninstaller, and cleanup scripts for Linux, macOS, and Windows that install the command and the skill for Claude Code, Codex, or any skills directory, and `lspc update` to move to the latest release.
- Commands keep working on hosts that end the processes a command starts. When the daemon cannot start, or with `LSPC_DAEMON=off`, a command runs inside the CLI process; a note reports a daemon that was killed instead of stopping; and `lspc daemon` can run as the host's own long-lived background command to keep language servers warm.

[Unreleased]: https://github.com/XiaoNetwork-Astral/lspc/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/XiaoNetwork-Astral/lspc/releases/tag/v0.1.0
