# OpenAI Codex CLI 接入示例

本文档说明如何在 OpenAI Codex CLI 中加载 MineAgent Skill、配置 stdio MCP Server，以及在隔离环境中执行非交互测试和选择记忆方式。

> 前置构建步骤、环境变量 `MINEAGENT_MOCK_SCENARIO` 说明与迁移指南见 [examples/README.md](README.md)。

---

## 1. Skill 放置路径

Codex 支持项目级与用户级两个标准 Skill 目录，将仓库中的 `skills/mineagent/`（必须同时包含 `SKILL.md` 与 `references/` 目录）复制或链接至以下任一路径：

- **项目级（推荐用于单项目隔离）**：`<workspace>/.agents/skills/mineagent/`
- **用户级（全局可用）**：`~/.codex/skills/mineagent/`

目录结构检查：

```text
<workspace>/.agents/skills/mineagent/
├── SKILL.md
└── references/
    ├── crafting.md
    ├── diagnosis.md
    ├── memory.md
    └── planning.md
```

---

## 2. MCP 配置（`config.toml`）

在 `~/.codex/config.toml`（或项目级 `.codex/config.toml`）中新增 `[mcp_servers.mineagent]` 段。

### 通用写法（`node` 已在 `PATH` 中）

```toml
[mcp_servers.mineagent]
command = "node"
args = ["/path/to/mineAgent/advisor/dist/src/mcp-server.js"]

[mcp_servers.mineagent.env]
MINEAGENT_MOCK_SCENARIO = "default"
```

### Windows + `mise` 环境推荐写法（绝对路径）

若 Windows 下默认 `PATH` 仅包含 `mise\shims\node.exe` 且非交互子进程无法定位 `mise`，请直接指定实际的 `node.exe` 绝对路径（TOML 中建议使用正斜杠 `/` 或双反斜杠 `\\`）：

```toml
[mcp_servers.mineagent]
command = "C:/Users/Half/AppData/Local/mise/installs/node/20.20.2/node.exe"
args = ["E:/Work/mineAgent/advisor/dist/src/mcp-server.js"]

[mcp_servers.mineagent.env]
MINEAGENT_MOCK_SCENARIO = "default"
```

---

## 3. 非交互调用与隔离 `CODEX_HOME` 测试

### 标准非交互执行（`codex exec --json`）

```powershell
codex exec --json "先调用 pack_get_profile 确认当前存档，再帮我算 10 块铁板还缺多少铁。"
```

若需要多轮接续同一 Codex 会话：

```powershell
codex exec resume <session_id> --json "这次改用压片机帮我算 2 个铁齿轮的用料。"
```

### 隔离 `CODEX_HOME` 测试提醒（强烈建议）

运行验收测试、切换 Mock 场景或验证记忆行为时，**切勿直接污染用户默认的 `~/.codex/`**（包括 `config.toml`、`sessions/`、`memories_1.sqlite` 以及用户已配置的其他个人 MCP，如 `magpie-memory`）。

请使用临时目录作为独立 `CODEX_HOME`，仅复制鉴权所需的只读 `auth.json`（若使用 API Key 认证也可直接注入环境变量），并在该隔离目录下直接生成仅含 `mineagent` 的 `config.toml` 后运行 `codex exec --json`：

```powershell
# 1. 创建隔离目录并复制只读 auth.json（示例路径放在临时工作区）
$TmpHome = "C:\Users\Half\.gemini\antigravity\scratch\teamwork_tmp\codex-isolated-home"
New-Item -ItemType Directory -Force -Path $TmpHome | Out-Null
Copy-Item "$env:USERPROFILE\.codex\auth.json" "$TmpHome\auth.json" -Force

# 2. 写入隔离的 config.toml（只包含 mineagent，使用 WriteAllText 避免 PS 5.1 生成 UTF-8 BOM）
$Toml = @'
[mcp_servers.mineagent]
command = "C:/Users/Half/AppData/Local/mise/installs/node/20.20.2/node.exe"
args = ["E:/Work/mineAgent/advisor/dist/src/mcp-server.js"]

[mcp_servers.mineagent.env]
MINEAGENT_MOCK_SCENARIO = "default"
'@
[System.IO.File]::WriteAllText("$TmpHome\config.toml", $Toml)

# 3. 切换 CODEX_HOME 到隔离目录后执行（不会读取 ~/.codex/config.toml）
$env:CODEX_HOME = $TmpHome
codex exec --json "检查当前存档并算 10 块铁板还需要多少铁锭。"
```

> **Windows PowerShell 5.1 传参提示**：不要在 PowerShell 5.1 中直接使用 `-c 'mcp_servers.mineagent.args=["..."]'` 传入 TOML 数组参数——PowerShell 5.1 调用原生可执行文件时会剥离内层双引号，导致 Codex 报错 `invalid type: string "[...]", expected a sequence`。应优先写入隔离的 `$TmpHome\config.toml`；若需在纯无配置基线中忽略所有 `config.toml`，可改用 `--ignore-user-config`。
>
> 若某次运行不需要保留 Codex 会话或记忆，可追加 `--ephemeral` 参数；测试结束后清理 `$TmpHome` 及临时工作区即可，保证全局环境零残留。

---

## 4. 记忆方式对比与多存档隔离注意

每个 `worldId` 只能选定**单一主记忆入口**（详见 [references/memory.md](../references/memory.md)），避免同时写入原生记忆和工作区文件造成「当前目标」冲突。

| 记忆模式 | Codex 配置/启用方式 | 优点 | 多存档（`worldId`）隔离注意事项 |
| --- | --- | --- | --- |
| **工作区文件方式（推荐）** | 保持工作区可写，Agent 维护 `.mineagent/worlds/<worldId>/WORLD.md` | 按 `worldId` 物理分文件，确定性读写；当前状态与 `## 历史记录` 清晰分离；玩家可直接查看编辑 | 每次更新前须先读取原文并核对文件内 `worldId` 与 `pack_get_profile().worldId` 一致 |
| **Codex 原生记忆（`features.memories`）** | 在配置或命令行启用 `--enable memories`（或 `features.memories = true`） | 由 Codex 原生管理跨会话记忆与自动归纳 | 原生记忆（如 `memories_1.sqlite`）若未按 `worldId` 分库，存在跨存档混入风险：必须要求每条记忆携带 `[MineAgent][world:<worldId>]` 标识，并在召回后逐条核对 `worldId`，归属不清的记录一律跳过，关键目标须向玩家核实 |
| **仅会话模式** | 使用 `--ephemeral` 或在只读沙箱下运行，且不写入工作区文件 | 零副作用、不留状态；适合临时算料或公共设备 | 每次对话仅依赖当前上下文与实时 MCP 游戏数据，Agent 须明确告知本轮未持久化保存 |

> **自动游玩日志提示**：Codex CLI 若无法在游戏退出时被后台 MCP 通知主动唤起，下次重新进入同一存档并调用 `pack_get_profile` 时，会自动检出 `data.playLog.pendingSummaryCount` 并通过 `playlog_list` / `playlog_edit` 完成补总结（与单一主记忆源配合，不另存冲突的当前目标）。
