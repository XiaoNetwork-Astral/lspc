# lspc

English | [中文](README.zh.md)

`lspc` gives a coding agent the code intelligence an editor has: go to definition, find references, hover types, list symbols, find implementations, trace callers, and check errors after an edit. It runs real language servers (typescript-language-server, pyright, gopls, rust-analyzer, clangd, and others) in a shared background process, and the agent reaches them through the `lspc` command and the bundled skill. It is meant for harnesses without native LSP support, such as Codex or a custom agent

## Developer preview

LSPC is at 0.1, so commands and output may still change; see the [changelog](CHANGELOG.md)

The installer requires **Node.js 22+**, **npm**, and **Git**. LSPC does not download language servers: install the ones you need yourself, and `lspc servers` shows which ones it found and how to install the rest

## Install

Run the following command to install `lspc` and add its skill to every supported harness found on this machine (Claude Code, Codex):

**Linux / macOS:**

```bash
curl -fsSL https://github.com/XiaoNetwork-Astral/lspc/releases/latest/download/installer.sh | bash
```

**Windows (PowerShell):**

```powershell
irm https://github.com/XiaoNetwork-Astral/lspc/releases/latest/download/installer.ps1 | iex
```

To install into one harness only, name it after `install`: `claude`, `codex`, or `other <SKILLS_DIR>` for any harness that reads skills from a directory:

```bash
curl -fsSL https://github.com/XiaoNetwork-Astral/lspc/releases/latest/download/installer.sh | bash -s -- install other ~/my-agent/skills
```

```powershell
& ([scriptblock]::Create((irm https://github.com/XiaoNetwork-Astral/lspc/releases/latest/download/installer.ps1))) install codex
```

## Update

```bash
lspc update --check   # see whether a newer release exists
lspc update           # move to it and refresh the installed skills
```

## Uninstall

Run the following command to uninstall the project from every supported harness:

**Linux / macOS:**

```bash
curl -fsSL https://github.com/XiaoNetwork-Astral/lspc/releases/latest/download/installer.sh | bash -s -- uninstall
```

**Windows (PowerShell):**

```powershell
& ([scriptblock]::Create((irm https://github.com/XiaoNetwork-Astral/lspc/releases/latest/download/installer.ps1))) uninstall
```

Uninstalling keeps `~/.lspc`, which holds the checkout, your settings, trust records, and logs; delete it yourself if you no longer need it

## Cleanup (for special cases only)

The cleanup script finds and removes `lspc` automatically, and deletes this project's skill from the supported harness directories:

```bash
curl -fsSL https://github.com/XiaoNetwork-Astral/lspc/releases/latest/download/cleanup.sh | bash
```

```powershell
irm https://github.com/XiaoNetwork-Astral/lspc/releases/latest/download/cleanup.ps1 | iex
```

## Usage

Once the skill is installed, the agent uses `lspc` on its own: it looks up definitions and references instead of guessing from a text search, and runs `lspc diagnostics` on the files it has just edited. [skill/lspc/SKILL.md](skill/lspc/SKILL.md) is what the agent is told

### Commands

```bash
lspc definition src/app.ts:12:8               # where the symbol at line 12, column 8 is defined
lspc references src/app.ts:12 --symbol load   # every use of `load` from line 12, grouped by file
lspc hover src/app.ts --symbol App            # type and documentation of the declaration `App`
lspc calls src/app.ts --symbol load --both    # callers and callees
lspc implementation src/store.ts --symbol Store  # classes that implement an interface
lspc symbols src/app.ts                       # declarations in a file, as a tree
lspc workspace-symbols Config --file src/app.ts  # search declarations across the project
lspc diagnostics src/app.ts src/util.ts       # errors and warnings, read fresh from disk
lspc servers                                  # which servers exist, are installed, and are running
lspc restart [SERVER_ID]                      # restart one server or all of them
lspc stop                                     # stop the background daemon and its language servers
lspc daemon                                   # run the daemon in the foreground for hosts that end background processes
```

A location is `path:LINE:COL`, `path:LINE --symbol NAME`, or `path --symbol NAME`; lines and columns start at 1 and count characters as they appear in the file. The first command starts a per-user background daemon, which starts each language server the first time a file needs it. The daemon and each server stop after 30 idle minutes; `LSPC_IDLE_TIMEOUT` changes that. Most options also have a one-letter form, such as `-n` for `--limit`; for every option, see `lspc help <command>`

Output is plain text meant for an agent to read, and every location in it can be passed back to `lspc`. Errors go to stderr as `error: CODE: message`, and the exit code tells integrations what happened:

| Exit code | Meaning                                                                                                                                        |
| --------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `0`       | Success, including an empty result                                                                                                             |
| `1`       | Bad arguments, a missing file, or a symbol that could not be found                                                                             |
| `2`       | No language server is installed or configured for the file, or it lacks the feature                                                            |
| `3`       | The language server failed to start, crashed, timed out, or errored, or `diagnostics` could not check a file because the server was still busy |
| `4`       | The background daemon could not be reached                                                                                                     |

### Configuration

Most projects need none. Global settings go in `~/.lspc/config.json`. A project can ship `.lspc.json`, which takes effect only after you run `lspc trust` in it, because a project file can make LSPC run programs. Server entries use the same fields as Claude Code's `.lsp.json`, so existing ones can be reused as is; see [configuration](skill/lspc/references/configuration.md)

<details>
<summary>Built-in language servers</summary>

Where a language has several servers, the first one installed is used; the others can be turned on in the configuration.

| Language               | Servers                                                            |
| ---------------------- | ------------------------------------------------------------------ |
| TypeScript, JavaScript | typescript-language-server, vtsls; deno in Deno projects           |
| Python                 | pyright, basedpyright, ty, pylsp                                   |
| Go                     | gopls                                                              |
| Rust                   | rust-analyzer                                                      |
| C, C++                 | clangd                                                             |
| Java                   | jdtls                                                              |
| Kotlin                 | kotlin-lsp                                                         |
| C#                     | roslyn, csharp-ls                                                  |
| F#                     | fsautocomplete                                                     |
| Lua                    | lua-language-server                                                |
| Shell                  | bash-language-server                                               |
| YAML, JSON, CSS, HTML  | yaml-language-server, vscode-langservers-extracted                 |
| Vue, Svelte, Astro     | vue-language-server, svelte-language-server, astro-language-server |
| PHP                    | intelephense                                                       |
| Ruby                   | ruby-lsp, solargraph                                               |
| Elixir                 | elixir-ls                                                          |
| Zig                    | zls                                                                |
| Dart                   | dart                                                               |
| OCaml                  | ocamllsp                                                           |
| Haskell                | haskell-language-server                                            |
| Swift                  | sourcekit-lsp                                                      |
| Terraform              | terraform-ls                                                       |
| LaTeX                  | texlab                                                             |
| Dockerfile             | docker-langserver                                                  |
| Gleam                  | gleam                                                              |
| Clojure                | clojure-lsp                                                        |
| Nix                    | nixd                                                               |
| Typst                  | tinymist                                                           |
| Markdown               | marksman                                                           |
| TOML                   | taplo                                                              |
| Lint (off by default)  | eslint, biome, oxlint                                              |

</details>

### Environment variables

| Variable            | Description                                                                                            | Default   |
| ------------------- | ------------------------------------------------------------------------------------------------------ | --------- |
| `LSPC_HOME`         | Settings, trust records, logs, and daemon state                                                        | `~/.lspc` |
| `LSPC_IDLE_TIMEOUT` | Seconds the daemon and its language servers stay up with no requests; `0` keeps them until `lspc stop` | `1800`    |
| `LSPC_DAEMON`       | `off` runs every command without the daemon                                                            | unset     |

## License

Copyright (c) 2026 BlueFunny & Claude, released under the [MIT](LICENSE) license

This project is not affiliated with Anthropic or OpenAI
