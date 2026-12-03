# Configuring lspc

Most projects need no configuration: LSPC ships a catalog of common language servers and starts the ones that are installed. Configuration is for adding a server the catalog lacks, changing a server's command or settings, or turning servers on and off.

## Where configuration lives

| Layer            | File                                             | Notes                                                      |
| ---------------- | ------------------------------------------------ | ---------------------------------------------------------- |
| Built-in catalog | —                                                | `lspc servers` lists it                                    |
| Global           | `~/.lspc/config.json` (`$LSPC_HOME/config.json`) | applies everywhere                                         |
| Project          | `<project>/.lspc.json`                           | used only after the user runs `lspc trust` in that project |

Later layers override earlier ones, field by field, per server id. The project directory is the one given with `--project DIR`, else the nearest ancestor with a `.git` entry, else the current directory.

A project file can make LSPC run programs, so it stays inactive until a person approves it with `lspc trust`. Editing the file withdraws the approval until it is trusted again; `lspc trust --revoke` withdraws it explicitly.

## Server entries

```json
{
  "servers": {
    "gopls": {
      "command": "gopls",
      "args": ["serve"],
      "extensionToLanguage": { ".go": "go" },
      "settings": { "gopls": { "staticcheck": true } }
    },
    "eslint": { "disabled": false },
    "pyright": { "disabled": true }
  }
}
```

The field names match Claude Code's `.lsp.json`, so an entry from a Claude Code plugin can be pasted in as is.

| Field                                                 | Meaning                                                                                                                                                                             |
| ----------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `command`, `args`                                     | Program and arguments; required for a new server. The program is looked up in the project's local tool directories (such as `node_modules/.bin` or a virtualenv) and then on `PATH` |
| `transport`                                           | Only `"stdio"` is supported                                                                                                                                                         |
| `extensionToLanguage`                                 | File extension (`.go`) or exact file name (`Dockerfile`) → LSP language id; required for a new server                                                                               |
| `rootMarkers`                                         | Files that mark a server root, searched upward from the file, e.g. `["go.work", "go.mod"]`; a nested array gives priority tiers                                                     |
| `excludeMarkers`, `strictRoot`                        | Skip the server when an exclude marker is found first, or when no root marker is found                                                                                              |
| `env`                                                 | Extra environment variables for the server                                                                                                                                          |
| `initializationOptions`                               | Sent with the `initialize` request                                                                                                                                                  |
| `settings`                                            | Sent with `workspace/didChangeConfiguration` and used to answer `workspace/configuration`                                                                                           |
| `workspaceFolder`                                     | Fixed root instead of marker detection                                                                                                                                              |
| `startupTimeout`, `requestTimeout`, `shutdownTimeout` | Milliseconds; defaults 60000, 60000, 5000                                                                                                                                           |
| `restartOnCrash`, `maxRestarts`                       | Restart after a crash, at most `maxRestarts` times in 10 minutes; defaults true, 3                                                                                                  |
| `diagnostics`                                         | Include this server's diagnostics; default true                                                                                                                                     |
| `diagnosticsSettleMs`                                 | Milliseconds to wait for further pushed diagnostics after the first fresh batch arrives; default 150                                                                                |
| `disabled`                                            | `true` turns a server off; `false` turns on a catalog server that is off by default (eslint, biome, oxlint)                                                                         |
| `group`, `priority`                                   | Servers in one group are alternatives; only the available one with the lowest priority starts                                                                                       |
| `installHint`                                         | Shown when the program is not found                                                                                                                                                 |

String values may use `${LSPC_PROJECT_DIR}`, `${LSPC_HOME}`, `${LSPC_CONFIG_DIR}` (the directory of the file the entry is in), and `${env:NAME}`. `${CLAUDE_PROJECT_DIR}` and `${CLAUDE_PLUGIN_ROOT}` are accepted as aliases of the project and config directories.

A built-in server may set environment variables of its own; a variable in your `env` replaces it. jdtls is one: LSPC adds `-Dorg.gradle.daemon.registry.base=$LSPC_HOME/cache/gradle-daemon` to `JDK_JAVA_OPTIONS`, so command-line Gradle builds never run inside the Gradle daemons that jdtls starts. If you set `JDK_JAVA_OPTIONS` for jdtls, include that option yourself.

Run `lspc restart` after changing configuration so running servers pick it up.
