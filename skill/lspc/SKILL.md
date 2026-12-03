---
name: lspc
description: Precise code intelligence from real language servers through the `lspc` command - go to definition, find references, hover types, list symbols, find implementations, trace callers, and check errors after edits. Use it when a text search is ambiguous, before changing a symbol other code depends on, and after editing source files.
---

# Code intelligence with lspc

`lspc` runs the project's language servers (typescript-language-server, pyright, gopls, rust-analyzer, clangd, and others) in a shared background process and answers questions about the code the way an editor does. Answers come from the compiler's own understanding of the code, so they follow imports, overloads, and re-exports that a text search misses.

Use a plain text search for words and strings. Use `lspc` for questions about program structure: where something is defined, who uses it, what type it has, what calls it.

## Commands

Every position-based command takes a location: `path:LINE:COL`, `path:LINE --symbol NAME`, or `path --symbol NAME`. Lines and columns start at 1 and count characters as you see them in the file. Naming the symbol is the most reliable form: `--symbol` (`-s`) finds it on the given line; with no line it looks among the file's declarations, then at its first use, so an imported name works too.

```text
lspc definition <loc>          where the symbol is defined          (alias: def)
lspc type-definition <loc>     where its type is defined            (alias: typedef)
lspc implementation <loc>      implementations of an interface/abstract member (alias: impl)
lspc references <loc>          every use, grouped by file           (alias: refs)
lspc hover <loc>               type signature and documentation
lspc calls <loc>               callers (--outgoing: callees, --both)
lspc symbols <file>            declarations in a file, as a tree   (--depth N)
lspc workspace-symbols <query> declarations across the project      (alias: wsym)
lspc diagnostics <file...>     errors and warnings, fresh from disk (alias: diag; --severity error)
lspc servers [--file <file>]   which servers exist, are installed, apply, and are running
lspc restart [serverId]        restart one server or all of them
lspc stop                      stop the daemon and every language server
```

`workspace-symbols` asks the servers that are already running; add `--file <any file of that language>` to start the right one first. `references --exclude-declaration` leaves out the definition itself.

Shared options: `-n N` (`--limit`, default 50 results), `-t MS` (`--timeout`), `-C DIR` (`--cwd`), and `-p DIR` (`--project`) when the project root is not the nearest directory containing `.git`. Most other options have a one-letter form too; run `lspc help <command>` for the rest.

## Working with it

- Pass the files you changed to `lspc diagnostics` after editing, and fix what it reports before moving on. It rereads the files from disk, so it always checks what you just wrote. A file reported as `not checked` (exit code 3) had a server that was still busy, usually importing the project after it started; run the command again in a little while. A `diagnostics may be stale` note means the server sent nothing new within `--timeout`; a larger `--timeout` waits longer. The project's own build, type-check, and test commands remain the final word; `lspc` gives fast feedback between them.
- Look up references before you rename, remove, or change the signature of a symbol, so every use gets updated.
- The first call in a project starts the language server, which can take several seconds; large projects index for longer. A `note: ... still indexing` line means the results may be incomplete; run the command again shortly.
- If every `lspc` call is as slow as the first, or a note says the previous daemon was killed, the harness is ending background processes when each command finishes. If the harness can run a long-lived background command, start `lspc daemon` there once; later calls reuse it.
- Paths in the output are relative to the current directory when they are inside it. `path:line:col` locations can be passed straight back into `lspc`.

## When something is missing

- `error: NOT_INSTALLED` means the language server is not installed. Show the user the install hint from the error and continue with text search; install software only when the user asks you to.
- `error: NO_SERVER` means no server is configured for that file type. Continue with text search, and run `lspc servers --file <file>` if you need to explain why.
- `note: <path> is not trusted` means the project ships a `.lspc.json` that LSPC will not run until the user approves it. Tell the user; they can run `lspc trust` themselves.
- `error: START_FAILED` shows the server's last stderr lines and its log file. `error: BROKEN` means it crashed repeatedly; LSPC retries on its own after a pause, and `lspc servers` shows the log file. Read the log when the reason is not obvious, and run `lspc restart <serverId>` once the cause is fixed.

Configuration (adding servers, settings, the trust model) is described in [references/configuration.md](references/configuration.md).
