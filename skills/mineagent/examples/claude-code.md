# Claude Code 接入示例

本文档说明如何在 Claude Code 中加载 MineAgent Skill、配置严格隔离的 stdio MCP Server，以及在原生项目记忆 `MEMORY.md`、工作区文件模式与 **OAuth 兼容的仅会话模式**之间做出选择。

> 前置构建步骤、环境变量 `MINEAGENT_MOCK_SCENARIO` 说明与迁移指南见 [examples/README.md](README.md)。

---

## 1. Skill 放置路径

Claude Code 会自动发现工作区或用户目录下的 `.claude/skills/`。将仓库中的 `skills/mineagent/`（必须包含 `SKILL.md` 与 `references/`）复制或链接至以下任一路径：

- **项目级（推荐）**：`<workspace>/.claude/skills/mineagent/`
- **用户级（全局可用）**：`~/.claude/skills/mineagent/`

---

## 2. MCP 配置（`.mcp.json` 与 `--strict-mcp-config`）

### 项目级 `.mcp.json` 示例

在工作区根目录放置 `.mcp.json`：

```json
{
  "mcpServers": {
    "mineagent": {
      "command": "node",
      "args": ["/path/to/mineAgent/advisor/dist/src/mcp-server.js"],
      "env": {
        "MINEAGENT_MOCK_SCENARIO": "default"
      }
    }
  }
}
```

### Windows + `mise` 环境推荐写法（绝对路径）

若 Windows 非交互子进程无法从 `mise` shim 定位 Node，请在 `command` 中直接写 `node.exe` 绝对路径（保存为临时配置文件，例如 `mineagent-mcp.json`）：

```json
{
  "mcpServers": {
    "mineagent": {
      "command": "C:\\Users\\Half\\AppData\\Local\\mise\\installs\\node\\20.20.2\\node.exe",
      "args": ["E:\\Work\\mineAgent\\advisor\\dist\\src\\mcp-server.js"],
      "env": {
        "MINEAGENT_MOCK_SCENARIO": "default"
      }
    }
  }
}
```

### 使用 `--mcp-config` 与 `--strict-mcp-config` 隔离加载

当用户全局配置（如 `~/.claude.json`）中已安装其他个人记忆或无关 MCP（例如 `magpie-memory`）时，测试或专心游玩时务必加上 `--strict-mcp-config`，确保仅加载本次显式指定的 `mineagent`：

```powershell
claude -p "调用 pack_get_profile 确认当前存档并汇报。" `
  --mcp-config .\mineagent-mcp.json `
  --strict-mcp-config
```

---

## 3. 非交互执行示例（`stream-json`）

在自动化验证或轨迹采集时，配合 `-p --output-format stream-json --verbose` 获取完整的工具入参/出参事件流：

```powershell
claude -p "先核对当前存档与手持物品，再算 10 块铁板还缺多少铁。" `
  --mcp-config .\mineagent-mcp.json `
  --strict-mcp-config `
  --output-format stream-json `
  --verbose
```

多轮接续同一会话时，可从 `stream-json` 首条系统事件提取 `session_id`，使用 `--resume <session_id>` 继续对话：

```powershell
claude -p "接着上次的，今天先干嘛？" `
  --resume <session_id> `
  --mcp-config .\mineagent-mcp.json `
  --strict-mcp-config `
  --output-format stream-json `
  --verbose
```

---

## 4. 三种记忆方式对比与默认仅会话参数

每个 `worldId` 应只启用**单一主记忆来源**（详见 [references/memory.md](../references/memory.md)）。

### 方式 A：工作区文件方式（推荐，天然按 `worldId` 隔离）

- 在当前工作区维护 `.mineagent/worlds/<worldId>/WORLD.md`。
- 同一工作区下切换多个同名或异名存档时，各自落盘到独立的 `<worldId>/WORLD.md`，不会互相覆盖。
- 每次写入前必须先读取原文并核对文件内 `worldId` 与 `pack_get_profile().worldId` 一致。

### 方式 B：Claude Code 原生项目记忆 `MEMORY.md`

- Claude Code 的原生记忆通常按**工作区路径映射**存放在 `~/.claude/projects/<project-slug>/memory/MEMORY.md`。
- **多存档 `worldId` 隔离重要提示**：如果你在**同一个工作区目录**先后打开多个不同 Minecraft 存档（例如先开 `default`，又切换到 `same-name-alt`），它们会命中同一份项目 `MEMORY.md`！
- 因此使用原生 `MEMORY.md` 时必须遵守：
  1. 不要混写无归属的全局「当前目标」；每条设施、目标、偏好与历史必须按 `worldId` 分节或显式标注 `[MineAgent][world:<worldId>]`。
  2. 新开会话或压缩上下文后，必须先调用 `pack_get_profile` 取得当前 `worldId`，再筛选对应 `worldId` 的段落使用；归属不清的条目一律跳过或向玩家核实。

### 方式 C：仅会话模式（默认 OAuth 兼容方案）

仅需临时查询配方、算料或验证不落盘场景时，**默认使用兼容本机 OAuth 登录（`claude auth status` 显示 `oauth_token`）的以下参数组合**：

```powershell
claude -p "先查下当前我在哪、手里拿着什么，再帮我算 10 块铁板还缺多少铁，并这次用压片机（pack:iron_gear_press）帮我算 2 个铁齿轮的用料。" `
  --no-session-persistence `
  --disallowedTools Write,Edit,MultiEdit,NotebookEdit,Bash `
  --mcp-config .\mineagent-mcp.json `
  --strict-mcp-config `
  --output-format stream-json `
  --verbose
```

参数说明：
- `--no-session-persistence`：不落盘持久化当前 Claude 会话记录。
- `--disallowedTools Write,Edit,MultiEdit,NotebookEdit,Bash`：禁止写入工作区文件或执行修改命令（确保零文件副作用）。
- `--strict-mcp-config`：只加载 `--mcp-config` 指定的服务，隔离用户全局记忆或个人 MCP。

> **关于 `--bare` 的重要提醒**：`--bare` 仅适用于配置了 `ANTHROPIC_API_KEY` 或 `apiKeyHelper` 的纯 API Key 环境，**不会读取本机 OAuth 登录凭据**。使用 Claude OAuth 登录的用户请勿传 `--bare`，直接采用上述 `--no-session-persistence` + `--disallowedTools Write,Edit,MultiEdit,NotebookEdit,Bash` + `--strict-mcp-config` 组合即可。

---

## 5. 临时隔离测试后的清理提示

若在独立临时沙箱目录执行过 `claude -p` 测试，Claude Code 会在 `~/.claude/projects/<tmp-slug>/` 下为该临时工作区创建项目目录（若未传 `--no-session-persistence` 还会包含会话与 `memory/`）。验证结束后请同步清理临时沙箱目录与对应的 `~/.claude/projects/<tmp-slug>/` 目录，避免残留测试档案。
