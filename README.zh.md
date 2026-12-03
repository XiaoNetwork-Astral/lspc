# lspc

[English](README.md) | 中文

`lspc` 让编程 Agent 拥有编辑器级别的代码智能：跳转到定义、查找引用、查看类型、列出符号、查找实现、追踪调用方，以及在修改后检查错误。它在一个共享的后台进程里运行真正的语言服务器（typescript-language-server、pyright、gopls、rust-analyzer、clangd 等），Agent 通过 `lspc` 命令和随附的 skill 使用它们。本项目面向没有原生 LSP 支持的 harness，例如 Codex 或自建的 Agent

## 开发者预览

LSPC 目前是 0.1 版，命令和输出格式仍可能变化，详见[更新日志](CHANGELOG.md)

安装程序需要 **Node.js 22+**、**npm** 和 **Git**。LSPC 不会自动下载语言服务器：需要哪个请自行安装，`lspc servers` 会列出已找到的服务器以及其余服务器的安装方法

## 安装

运行下列命令即可安装 `lspc`，并把 skill 装到本机找到的所有受支持 harness 中（Claude Code、Codex）：

**Linux / macOS：**

```bash
curl -fsSL https://github.com/XiaoNetwork-Astral/lspc/releases/latest/download/installer.sh | bash
```

**Windows (PowerShell)：**

```powershell
irm https://github.com/XiaoNetwork-Astral/lspc/releases/latest/download/installer.ps1 | iex
```

只装到某一个 harness 时，在 `install` 后写明目标：`claude`、`codex`，或者 `other <SKILLS_DIR>`（适用于任何从目录读取 skill 的 harness）：

```bash
curl -fsSL https://github.com/XiaoNetwork-Astral/lspc/releases/latest/download/installer.sh | bash -s -- install other ~/my-agent/skills
```

```powershell
& ([scriptblock]::Create((irm https://github.com/XiaoNetwork-Astral/lspc/releases/latest/download/installer.ps1))) install codex
```

## 更新

```bash
lspc update --check   # 查看是否有新版本
lspc update           # 更新到新版本，并刷新已安装的 skill
```

## 卸载

运行下列命令即可从所有受支持的 harness 中卸载本项目：

**Linux / macOS：**

```bash
curl -fsSL https://github.com/XiaoNetwork-Astral/lspc/releases/latest/download/installer.sh | bash -s -- uninstall
```

**Windows (PowerShell)：**

```powershell
& ([scriptblock]::Create((irm https://github.com/XiaoNetwork-Astral/lspc/releases/latest/download/installer.ps1))) uninstall
```

卸载会保留 `~/.lspc`，其中有程序本体、设置、信任记录和日志；不再需要时请自行删除

## 清理（仅限特殊情况）

清理脚本会自动查找并删除 `lspc`，同时从受支持的 harness 目录中删除本项目的 skill：

```bash
curl -fsSL https://github.com/XiaoNetwork-Astral/lspc/releases/latest/download/cleanup.sh | bash
```

```powershell
irm https://github.com/XiaoNetwork-Astral/lspc/releases/latest/download/cleanup.ps1 | iex
```

## 使用

装好 skill 后，Agent 会自行使用 `lspc`：用它查找定义和引用，而不是靠文本搜索去猜；改完文件后对这些文件运行 `lspc diagnostics`。Agent 收到的说明见 [skill/lspc/SKILL.md](skill/lspc/SKILL.md)

### 命令

```bash
lspc definition src/app.ts:12:8               # 第 12 行第 8 列的符号在哪里定义
lspc references src/app.ts:12 --symbol load   # 第 12 行的 `load` 的所有引用，按文件分组
lspc hover src/app.ts --symbol App            # 声明 `App` 的类型和文档
lspc calls src/app.ts --symbol load --both    # 调用方和被调用方
lspc implementation src/store.ts --symbol Store  # 实现某个接口的类
lspc symbols src/app.ts                       # 文件中的声明，以树形列出
lspc workspace-symbols Config --file src/app.ts  # 在整个项目中搜索声明
lspc diagnostics src/app.ts src/util.ts       # 错误和警告，每次都从磁盘重新读取
lspc servers                                  # 有哪些服务器、是否已安装、是否在运行
lspc restart [SERVER_ID]                      # 重启某个服务器或全部服务器
lspc stop                                     # 停止后台 daemon 和其中的语言服务器
lspc daemon                                   # 在前台运行 daemon，供每条命令结束后就清理后台进程的宿主使用
```

位置可以写成 `path:LINE:COL`、`path:LINE --symbol NAME` 或 `path --symbol NAME`；行号和列号从 1 开始，列按文件中看到的字符计数。第一条命令会启动当前用户的后台 daemon，它在某个文件第一次需要时才启动对应的语言服务器。daemon 和每个语言服务器空闲 30 分钟后停止，可用 `LSPC_IDLE_TIMEOUT` 调整。多数选项还有单字母写法，比如 `-n` 等同于 `--limit`；全部选项见 `lspc help <command>`

输出是给 Agent 读的纯文本，其中的每个位置都可以原样传回 `lspc`。错误以 `error: CODE: message` 的形式写到 stderr，退出码告诉集成方发生了什么：

| 退出码 | 含义                                                                                        |
| ------ | ------------------------------------------------------------------------------------------- |
| `0`    | 成功，包括结果为空                                                                          |
| `1`    | 参数错误、文件不存在，或找不到符号                                                          |
| `2`    | 该文件没有已安装或已配置的语言服务器，或服务器不支持该功能                                  |
| `3`    | 语言服务器启动失败、崩溃、超时或返回错误，或 `diagnostics` 因服务器仍在忙而没能检查某个文件 |
| `4`    | 无法连接后台 daemon                                                                         |

### 配置

大多数项目不需要配置。全局设置写在 `~/.lspc/config.json`。项目可以自带 `.lspc.json`，但要在该项目里运行 `lspc trust` 之后才会生效，因为项目配置能让 LSPC 运行任意程序。服务器条目的字段与 Claude Code 的 `.lsp.json` 相同，现有条目可以直接复用；详见[配置说明](skill/lspc/references/configuration.md)（英文）

<details>
<summary>内置的语言服务器</summary>

同一种语言有多个服务器时，使用第一个已安装的；其余的可以在配置中启用。

| 语言                   | 服务器                                                             |
| ---------------------- | ------------------------------------------------------------------ |
| TypeScript、JavaScript | typescript-language-server、vtsls；Deno 项目中为 deno              |
| Python                 | pyright、basedpyright、ty、pylsp                                   |
| Go                     | gopls                                                              |
| Rust                   | rust-analyzer                                                      |
| C、C++                 | clangd                                                             |
| Java                   | jdtls                                                              |
| Kotlin                 | kotlin-lsp                                                         |
| C#                     | roslyn、csharp-ls                                                  |
| F#                     | fsautocomplete                                                     |
| Lua                    | lua-language-server                                                |
| Shell                  | bash-language-server                                               |
| YAML、JSON、CSS、HTML  | yaml-language-server、vscode-langservers-extracted                 |
| Vue、Svelte、Astro     | vue-language-server、svelte-language-server、astro-language-server |
| PHP                    | intelephense                                                       |
| Ruby                   | ruby-lsp、solargraph                                               |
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
| Lint（默认关闭）       | eslint、biome、oxlint                                              |

</details>

### 环境变量

| 变量                | 说明                                                                      | 默认值    |
| ------------------- | ------------------------------------------------------------------------- | --------- |
| `LSPC_HOME`         | 设置、信任记录、日志和 daemon 状态目录                                    | `~/.lspc` |
| `LSPC_IDLE_TIMEOUT` | daemon 和语言服务器无请求时保持运行的秒数；`0` 表示一直运行到 `lspc stop` | `1800`    |
| `LSPC_DAEMON`       | 设为 `off` 时每条命令都不经过 daemon，直接在当前进程中运行                | 未设置    |

## 许可证

Copyright (c) 2026 BlueFunny & Claude，基于 [MIT](LICENSE) 许可证发布

本项目与 Anthropic、OpenAI 均无官方关联
