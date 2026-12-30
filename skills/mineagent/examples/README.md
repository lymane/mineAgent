# MineAgent 宿主接入与迁移示例

本目录提供 [MineAgent Skill](../SKILL.md) 与 TypeScript MCP Server（`advisor/`）在主流 Agent 宿主中的接入配置、非交互测试命令、记忆方式选择，以及从早期原型 `WorkspaceStore` 迁移到 v0.2 的操作指南。

## 目录索引

| 文档 | 适用对象 | 核心内容 |
| --- | --- | --- |
| [codex.md](codex.md) | OpenAI Codex CLI | Skill 目录、`[mcp_servers.mineagent]` 配置、`codex exec --json`、隔离 `CODEX_HOME` 与原生记忆对比 |
| [claude-code.md](claude-code.md) | Claude Code | Skill 目录、`.mcp.json` / `--strict-mcp-config`、`claude -p --output-format stream-json`、OAuth 兼容仅会话模式 |
| [opencode.md](opencode.md) | OpenCode | Skill 目录、`opencode.json` / `opencode.jsonc` `mcp.mineagent` 配置与记忆选择 |
| [hindsight.md](hindsight.md) | Hindsight MCP（可选） | `mineagent-<worldId>` 分库约定、当前档案与历史事件双层配合、离线/超时降级规则 |

---

## 1. 前置构建与环境排错

MineAgent Advisor 基于 Node.js `>=20` 与 TypeScript 构建。首次接入前需先安装依赖并编译 `advisor/`。

### 构建步骤（Windows PowerShell）

Windows PowerShell 5.1 不支持 `&&` 链接符，请使用分号 `;` 并检查 `$LASTEXITCODE`：

```powershell
cd advisor
pnpm install; if ($LASTEXITCODE -ne 0) { throw "pnpm install failed" }
pnpm run build; if ($LASTEXITCODE -ne 0) { throw "pnpm run build failed" }
pnpm test; if ($LASTEXITCODE -ne 0) { throw "pnpm test failed" }
```

构建成功后，stdio MCP 入口文件位于：

```text
<repo>/advisor/dist/src/mcp-server.js
```

### POSIX Shell（macOS / Linux / Git Bash）

```bash
cd advisor && pnpm install && pnpm run build && pnpm test
```

### Windows `mise` / Node `20.20.2` 路径排错

若在 Windows 下直接运行 `node` 或 `npm` 时看到 `mise\shims\node.exe` 报错（例如 `mise` 未加入系统 `PATH`，导致 shim 无法定位版本），可采用以下两种方式之一解决：

1. **临时在当前 PowerShell 会话前置实际 Node 安装目录**：
   ```powershell
   $env:PATH = "C:\Users\Half\AppData\Local\mise\installs\node\20.20.2;$env:PATH"
   node -v   # 应输出 v20.20.2
   npm -v    # 应输出 10.8.2
   ```
2. **在宿主 MCP 配置中直接使用 `node.exe` 绝对路径**：
   当宿主（如 Codex、Claude Code、OpenCode）通过非交互子进程启动 MCP Server 时，子进程可能继承不到用户交互 Shell 的 `PATH`。此时把配置中的 `"node"` 替换为 `C:\Users\Half\AppData\Local\mise\installs\node\20.20.2\node.exe`（TOML/JSON 中注意反斜杠转义或改用正斜杠 `/`）。

> **说明**：若在 Windows `cmd.exe` 下直接调用旧版 `node --test dist/test/*.test.js`，`cmd.exe` 不会自动展开 `*` 通配符。请始终通过 `advisor/` 下的 `pnpm test`（或使用 Node `>=20` 运行已修复的跨平台测试脚本）执行测试。

---

## 2. stdio MCP 启动入口与环境变量

### 启动命令

```text
node <repo>/advisor/dist/src/mcp-server.js
```

> 说明：早期 v0.2（M1/M2）暴露 6 个核心只读工具（`pack_get_profile`、`world_get_player_context`、`recipe_lookup`、`storage_get_inventory`、`bom_calculate`、`quest_plan_path`）。当前默认还包含区域/网络查询及本地档案工具，以及自动游玩日志工具 **`playlog_list`**（只读回看与待总结查询）和 **`playlog_edit`**（记录精简草稿、结算保存总结、按「别记」跳过）。若宿主不支持在游戏退出通知时主动唤起 Agent，无需额外配置——下次连接同一存档调用 `pack_get_profile` 时会自动从 `data.playLog.pendingSummaryCount` 检出并补总结（详见 [references/memory.md](../references/memory.md#7-自动游玩日志与会话生命周期playlog_list--playlog_edit)）。
>
> 原型阶段的 `ledger_read`、`ledger_update` 已移除；`recipe_preference` 默认不暴露。

### `MINEAGENT_MOCK_SCENARIO` 可选场景

在开发与宿主行为验证阶段，`mcp-server.ts` 支持通过环境变量 `MINEAGENT_MOCK_SCENARIO` 切换 `MockDataSource` 场景（未设置或为空白时默认使用 `"default"`；传入非法值会在连接 stdio 传输前快速失败并抛出 `INVALID_ARGUMENT`）：

| 取值 | 模拟世界与关键特征 | 典型用途 |
| --- | --- | --- |
| `default`（默认） | `TechPack-1.21.1` / `saves/My Tech World`（含 5 个任务节点，Java `long` 字符串 ID；可见库存 5 个铁锭、`omittedScopes: ["ae2_network"]`） | 常规配方查询、BOM 算料、任务规划与跨天档案流程 |
| `same-name-alt` | `OtherPack-1.21.1` / `saves/My Tech World`（与 `default` 同名但实例路径不同 → `worldId` 不同；`quests.nodes: []`） | 验证同名异实例隔离、切档后 `SESSION_EXPIRED` 与空任务回退 |
| `same-name-alt-save` | `TechPack-1.21.1` / `saves/backup/My Tech World`（同实例同名但存档路径不同 → `worldId` 不同） | 验证同实例下备份/同名子目录存档隔离 |
| `no-quests` | `TechPack-1.21.1` / `saves/My Tech World`（未启用 `quests.progress` 能力） | 验证 `quest_plan_path` 返回 `CAPABILITY_UNAVAILABLE` 及规划降级 |
| `lan-open` | `openToLan: true`（局域网已开放） | 验证所有游戏工具均被拒绝并返回 `NOT_SINGLEPLAYER` |

PowerShell 启动特定场景示例：

```powershell
$env:MINEAGENT_MOCK_SCENARIO = "same-name-alt"
C:\Users\Half\AppData\Local\mise\installs\node\20.20.2\node.exe E:\Work\mineAgent\advisor\dist\src\mcp-server.js
```

---

## 3. 从现有原型 `WorkspaceStore` 迁移指南

早期原型（v0.1 草案及早期进程内 `WorkspaceStore`）将基地台账、路线图和固定配方路线保存在进程内存中（对应早期的 `baseLedger`、`roadmap`、`pinnedRoutes` 或 `base_ledger.md` / `roadmap.md` / `pinned_routes.yaml`），并通过 `ledger_read` / `ledger_update` 工具读写。v0.2 已将记忆持久化交由宿主能力承接，因此升级前需完成数据与配置迁移。

### 迁移步骤

#### 第 1 步：升级前导出原型进程内记录

若当前仍在运行旧版原型且有在用记忆：

1. 在升级或重启旧服务进程**之前**，通过旧版的 `ledger_read`（或进程内导出接口）把每个活跃存档的 `baseLedger`、`roadmap` 和 `pinnedRoutes` 完整导出保存为文本/JSON 备份。
2. 记录每个旧条目对应的 `instancePath` 与 `savePath`，避免仅凭 `displayName` 混淆同名存档。

#### 第 2 步：核对目标 `worldId`

v0.2 通过 `advisor/src/workspace.ts` 中的 `computeWorkspaceId({ instancePath, savePath })` 计算稳定世界标识：

- 规范化规则：去除首尾空白 → 将 `\` 替换为 `/` → 去掉末尾 `/` → 全部转为小写。
- 计算方式：对 `<normalizedInstancePath>::<normalizedSavePath>` 计算 SHA-256，取前 12 位十六进制并加前缀 `ws_`，例如 `ws_a81f29c3de42`。

最稳妥的做法是在新环境中进入对应单机存档后，调用一次 `pack_get_profile`，直接使用返回顶层 `DataEnvelope.worldId` 作为目标目录名。

#### 第 3 步：将 `baseLedger` 与 `roadmap` 转入世界档案

根据你选用的宿主记忆模式，将导出的状态迁入对应位置（详见 [references/memory.md](../references/memory.md)）：

- **工作区文件模式（推荐）**：在宿主工作区创建 `.mineagent/worlds/<worldId>/WORLD.md`，按如下映射填入：
  - `baseLedger`（坐标、已建机器、自动化产线）→ `- **已建设施**`
  - `roadmap`（当前正在推进的阶段目标）→ `- **当前目标**`
  - `roadmap` 中已搁置或延后的计划 → `- **暂缓事项**`
  - 未解决的故障或卡点（未实测确认原因标为`待核实`）→ `- **未解决问题**`
  - 已完成目标或已解决旧问题的背景原因 → `## 历史记录`（按时间条目归档，不混入当前目标）
- **宿主原生记忆 / Hindsight**：按照对应宿主示例（如 [claude-code.md](claude-code.md) 的 `MEMORY.md` 或 [hindsight.md](hindsight.md) 的 `mineagent-<worldId>` 分库）写入同等结构的内容，并务必附带明确的 `worldId` 归属。

```markdown
# 主基地 · ws_a81f29c3de42

- **存档标识**：`ws_a81f29c3de42`（`My Tech World`）
- **已建设施**：主基地（主世界 12, 64, -8）；电力高炉两台。
- **当前目标**：开始建设 AE2 网络。
- **暂缓事项**：无。
- **未解决问题**：暂无已知问题。
- **建设偏好**：`pack:iron_gear` → `pack:iron_gear_press`（`pack:metal_press`，`dataRevision: 3`）

## 历史记录

- [迁移自旧原型] 完成前期电力高炉排查，线缆限流已换线解决。
```

#### 第 4 步：迁移 `pinnedRoutes`（按 `makeItemKey` 规范化）

v0.2 依据 `advisor/src/bom.ts` 中的 `makeItemKey(itemId, componentsKey)` 区分带组件（NBT/Data Component）与不带组件的物品：

- 无组件时：键为 `itemId`（如 `pack:iron_gear`）
- 有组件时：键为 `${itemId}#${componentsKey}`（如 `pack:circuit#tier=2`）

迁移落点取决于是否启用第 7 工具：

1. **当前 6 工具模式（默认）**：将旧 `pinnedRoutes` 按 `makeItemKey` 格式写入 `WORLD.md` 的 `- **建设偏好**`（同时记录 `recipeId`、`process` 与当时的 `dataRevision`）。后续 Agent 调用 `bom_calculate` 时会自动读取该项并传入单次 `preferredRecipes` 参数（格式 `{ "<itemKey>": "<recipeId>" }`）。
2. **若未来启用可选第 7 工具 `recipe_preference`**：`advisor/src/workspace.ts` 中的 `RecipePreferenceStore` 支持按 `worldId` 执行 `set / remove / list`（字段含 `itemKey`、`recipeId`、`mode: "prefer" | "require"`、`boundDataRevision`）。可将旧 `pinnedRoutes` 逐项导入 `RecipePreferenceStore`。
3. **版本复核**：无论采用哪种方式，迁移完成后首次进入新会话时，建议执行一次 `recipe_lookup` 核对当前 `dataRevision` 下原配方 ID 是否仍然生效；若失效，`bom_calculate` 会在 `recipeSelections` 中返回 `usedPreferred: false` 与 `fallbackReason`（如 `recipe_not_found`）。

#### 第 5 步：更新旧客户端工具调用与宿主配置

- **移除旧工具调用**：删除旧提示词、脚本或自动化配置中对 `ledger_read`、`ledger_update`、`world_memory_recall`、`world_memory_retain` 的调用。
- **更新 MCP 入口**：将宿主 MCP 配置指向 `node <repo>/advisor/dist/src/mcp-server.js`。
- **安装 Skill**：将仓库中的 `skills/mineagent/`（包含 `SKILL.md` 与 `references/`）放置到对应宿主的 Skill 目录。
