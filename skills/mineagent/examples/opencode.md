# OpenCode 接入示例

本文档说明如何在 OpenCode 中放置 MineAgent Skill、配置本地 stdio MCP Server，以及选择记忆保存方式。

> 前置构建步骤、环境变量 `MINEAGENT_MOCK_SCENARIO` 说明与迁移指南见 [examples/README.md](README.md)。

---

## 1. Skill 放置路径

OpenCode 支持以下三个标准 Skill 目录（优先使用项目级目录以便按仓库管理）：

- **OpenCode 项目级**：`<workspace>/.opencode/skills/mineagent/`
- **通用 Agent 约定项目级**：`<workspace>/.agents/skills/mineagent/`
- **用户全局目录**：`~/.config/opencode/skills/mineagent/`

请将仓库中的 `skills/mineagent/`（包含 `SKILL.md` 与 `references/` 目录）完整复制或软链接至上述任一路径。

---

## 2. MCP 配置（`opencode.json` / `opencode.jsonc`）

在项目根目录的 `opencode.json`（或 `opencode.jsonc`），或全局 `~/.config/opencode/opencode.json` 中配置 `mcp.mineagent`。

### 通用写法（`node` 已在 `PATH` 中）

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "mineagent": {
      "type": "local",
      "command": [
        "node",
        "/path/to/mineAgent/advisor/dist/src/mcp-server.js"
      ],
      "environment": {
        "MINEAGENT_MOCK_SCENARIO": "default"
      },
      "enabled": true
    }
  }
}
```

### Windows + `mise` 环境推荐写法（绝对路径）

若 Windows 下默认 `PATH` 中的 `mise\shims\node.exe` 在子进程中不可用，请将 `command[0]` 指向实际的 `node.exe` 绝对路径：

```json
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "mineagent": {
      "type": "local",
      "command": [
        "C:\\Users\\Half\\AppData\\Local\\mise\\installs\\node\\20.20.2\\node.exe",
        "E:\\Work\\mineAgent\\advisor\\dist\\src\\mcp-server.js"
      ],
      "environment": {
        "MINEAGENT_MOCK_SCENARIO": "default"
      },
      "enabled": true
    }
  }
}
```

---

## 3. 记忆方式选择说明

OpenCode 本身偏向工作区对话与插件生态；针对 MineAgent 的多存档管理，建议按以下优先级选择**单一主记忆来源**（详见 [references/memory.md](../references/memory.md)）：

1. **工作区文件方式（推荐）**：在可写工作区维护 `.mineagent/worlds/<worldId>/WORLD.md`。该方式天然按 `worldId` 隔离不同存档，更新前先读原文并核对 `worldId`，不受模型记忆插件差异影响。
2. **可选记忆 MCP（如 Hindsight）**：若你在 `opencode.json` 中同时接入了记忆 MCP，请按 [hindsight.md](hindsight.md) 的 `mineagent-<worldId>` 分库约定使用，并停用文件写入避免双写冲突。
3. **仅会话模式**：禁用工作区写权限或明确指示本轮不落盘时，仅依赖当前对话与 6 个只读游戏 MCP 工具辅助规划和算料，不主动写入档案。

---

## 4. 本机运行环境说明

若当前测试或开发机器上**尚未安装可用的 OpenCode CLI 可执行文件**（例如仅存在 `~/.config/opencode/` 配置目录或尚未安装的桌面端更新包），则无法在本地终端直接运行 `opencode` 非交互测试。请通过已安装 OpenCode CLI 或桌面客户端的目标环境加载上述配置执行验证，并在验收报告中如实记录本机环境条件，不得以离线模拟或伪造输出代替实测。
