# Changelog

All notable changes to this project are documented in this file. The format is
based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

## [0.2.0] - 2026-12-03

### Added

- Short forms for options: `-C` (`--cwd`), `-p` (`--project`), `-n` (`--limit`), `-t` (`--timeout`), `-v` (`--version`), `-s` (`--symbol`, and `--severity` for `diagnostics`), `-k` (`--occurrence`), `-x` (`--exclude-declaration`), `-i`, `-o` and `-b` (`--incoming`, `--outgoing`, `--both`), `-d` (`--depth`), `-f` (`--file`) and `-l` (`--language`). A short option takes its value as the next argument, as in `-n 100`.
- `--severity` accepts any prefix that names one level, such as `e` or `warn`.

### Changed

- `LSPC_IDLE_TIMEOUT` also sets how long an unused language server keeps running, which used to be a fixed 30 minutes. `0` now keeps the daemon and its servers running until `lspc stop`; it used to stop the daemon as soon as it was idle.
- `diagnostics` keeps waiting while a language server reports work in progress, such as jdtls importing a Gradle project, for up to 90 seconds per command. A file that still cannot be checked prints `not checked (<server> is still busy: <task>)` and the command exits with code 3, where it used to print `no diagnostics` and exit with 0. The note about possibly stale results now points to `--timeout`.
- Errors are reported with their real cause in a few places that used to hide it: a file that exists but cannot be read is no longer reported as `FILE_NOT_FOUND`; `workspace-symbols --language` reports a broken configuration instead of `NO_SERVER`; and the installer and cleanup scripts name the file and reason when a manifest, an npm link, a skills folder or a `SKILL.md` cannot be read or removed.

### Fixed

- jdtls starts its Gradle daemons in a registry of its own under `~/.lspc/cache/gradle-daemon`, set through `JDK_JAVA_OPTIONS`. A command-line Gradle build can no longer run inside one of those daemons and end when lspc stops.
- jdtls and rust-analyzer look for their project root only up to the project directory; they used to search up to the root of the drive.
- A scalar, array or `null` in a server's `settings` or `initializationOptions` replaces a built-in object at the same key instead of being ignored.
- `lspc servers` shows `no install hint` for a server without one, where it printed an empty `not installed: `.
- `lspc update` and the installer report a failing git command as an error instead of calling it divergent history, and the installer checks the release version as strictly as `lspc update`.
- `cleanup.ps1` stops when it cannot back up a skill folder, instead of deleting the folder after an incomplete copy.
- A document that another request closed while it was being reread from disk no longer gets a change notification.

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

[Unreleased]: https://github.com/XiaoNetwork-Astral/lspc/compare/v0.2.0...HEAD
[0.2.0]: https://github.com/XiaoNetwork-Astral/lspc/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/XiaoNetwork-Astral/lspc/releases/tag/v0.1.0
