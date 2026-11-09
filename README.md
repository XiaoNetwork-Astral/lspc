# lsps

English | [中文](README.zh.md)

`lsps` gives a coding agent the code intelligence an editor has: go to definition, find references, hover types, list symbols, find implementations, trace callers, and check errors after an edit. It runs real language servers (typescript-language-server, pyright, gopls, rust-analyzer, clangd, and others) in a shared background process, and the agent reaches them through the `lsps` command and the bundled skill. It is meant for harnesses without native LSP support, such as Codex or a custom agent

## Developer preview

LSPS is at 0.1, so commands and output may still change; see the [changelog](CHANGELOG.md)

The installer requires **Node.js 22+**, **npm**, and **Git**. LSPS does not download language servers: install the ones you need yourself, and `lsps servers` shows which ones it found and how to install the rest

## Install

Run the following command to install `lsps` and add its skill to every supported harness found on this machine (Claude Code, Codex):

**Linux / macOS:**

```bash
curl -fsSL https://github.com/XiaoNetwork-Astral/lsps/releases/latest/download/installer.sh | bash
```

**Windows (PowerShell):**

```powershell
irm https://github.com/XiaoNetwork-Astral/lsps/releases/latest/download/installer.ps1 | iex
```

To install into one harness only, name it after `install`: `claude`, `codex`, or `other <SKILLS_DIR>` for any harness that reads skills from a directory:

```bash
curl -fsSL https://github.com/XiaoNetwork-Astral/lsps/releases/latest/download/installer.sh | bash -s -- install other ~/my-agent/skills
```

```powershell
& ([scriptblock]::Create((irm https://github.com/XiaoNetwork-Astral/lsps/releases/latest/download/installer.ps1))) install codex
```

## Update

```bash
lsps update --check   # see whether a newer release exists
lsps update           # move to it and refresh the installed skills
```

## Uninstall

Run the following command to uninstall the project from every supported harness:

**Linux / macOS:**

```bash
curl -fsSL https://github.com/XiaoNetwork-Astral/lsps/releases/latest/download/installer.sh | bash -s -- uninstall
```

**Windows (PowerShell):**

```powershell
& ([scriptblock]::Create((irm https://github.com/XiaoNetwork-Astral/lsps/releases/latest/download/installer.ps1))) uninstall
```

Uninstalling keeps `~/.lsps`, which holds the checkout, your settings, trust records, and logs; delete it yourself if you no longer need it

## Cleanup (for special cases only)

The cleanup script finds and removes `lsps` automatically, and deletes this project's skill from the supported harness directories:

```bash
curl -fsSL https://github.com/XiaoNetwork-Astral/lsps/releases/latest/download/cleanup.sh | bash
```

```powershell
irm https://github.com/XiaoNetwork-Astral/lsps/releases/latest/download/cleanup.ps1 | iex
```

## Usage

Once the skill is installed, the agent uses `lsps` on its own: it looks up definitions and references instead of guessing from a text search, and runs `lsps diagnostics` on the files it has just edited. [skill/lsps/SKILL.md](skill/lsps/SKILL.md) is what the agent is told

### Commands

```bash
lsps definition src/app.ts:12:8               # where the symbol at line 12, column 8 is defined
lsps references src/app.ts:12 --symbol load   # every use of `load` from line 12, grouped by file
lsps hover src/app.ts --symbol App            # type and documentation of the declaration `App`
lsps calls src/app.ts --symbol load --both    # callers and callees
lsps implementation src/store.ts --symbol Store  # classes that implement an interface
lsps symbols src/app.ts                       # declarations in a file, as a tree
lsps workspace-symbols Config --file src/app.ts  # search declarations across the project
lsps diagnostics src/app.ts src/util.ts       # errors and warnings, read fresh from disk
lsps servers                                  # which servers exist, are installed, and are running
lsps restart [SERVER_ID]                      # restart one server or all of them
lsps stop                                     # stop the background daemon
```

A location is `path:LINE:COL`, `path:LINE --symbol NAME`, or `path --symbol NAME`; lines and columns start at 1 and count characters as they appear in the file. The first command starts a per-user background daemon, which starts each language server the first time a file needs it and exits after 30 idle minutes. For every option, see `lsps help <command>`

Output is plain text meant for an agent to read, and every location in it can be passed back to `lsps`. Errors go to stderr as `error: CODE: message`, and the exit code tells integrations what happened:

| Exit code | Meaning                                                                             |
| --------- | ----------------------------------------------------------------------------------- |
| `0`       | Success, including an empty result                                                  |
| `1`       | Bad arguments, a missing file, or a symbol that could not be found                  |
| `2`       | No language server is installed or configured for the file, or it lacks the feature |
| `3`       | The language server failed to start, crashed, timed out, or errored                 |
| `4`       | The background daemon could not be reached                                          |

### Configuration

Most projects need none. Global settings go in `~/.lsps/config.json`. A project can ship `.lsps.json`, which takes effect only after you run `lsps trust` in it, because a project file can make LSPS run programs. Server entries use the same fields as Claude Code's `.lsp.json`, so existing ones can be reused as is; see [configuration](skill/lsps/references/configuration.md)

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

| Variable            | Description                                     | Default   |
| ------------------- | ----------------------------------------------- | --------- |
| `LSPS_HOME`         | Settings, trust records, logs, and daemon state | `~/.lsps` |
| `LSPS_IDLE_TIMEOUT` | Seconds the daemon stays up with no requests    | `1800`    |

## License

Copyright (c) 2026 BlueFunny & Claude, released under the [MIT](LICENSE) license

This project is not affiliated with Anthropic or OpenAI
