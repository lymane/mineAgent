# Hindsight MCP 可选接入指南

Hindsight 是 MineAgent v0.2 支持的可选外部记忆后端，适合需要跨周期语义检索与经验归纳（例如「上次为什么放弃核电」「周五高炉跳电最后怎么解决的」）的宿主环境。MineAgent Advisor 的 6 个游戏工具完全独立于 Hindsight 运行；即使未部署或未启动 Hindsight，游戏查询与 BOM 算料仍可正常工作。

> 详细规范见 [references/memory.md](../references/memory.md) 与 [v0.2 开发方案](https://linear.app/lymane/document/mineagent-v02-%E5%BC%80%E5%8F%91%E6%96%B9%E6%A1%88-%E5%9C%A8-agent-harness-%E9%87%8C%E6%8E%A5%E7%9D%80%E7%8E%A9-c3b96b9d1ba0) 第 5、8 节参考链接。本文档仅提供通用接入约定，不绑定特定私有或未经实机核验的镜像版本号。

---

## 1. 宿主侧可选接入配置思路

Hindsight 由宿主直接配置并向 Agent 暴露其 MCP 工具；MineAgent Skill **不硬编码单一固定工具名**，而是由 Agent 在激活时识别宿主实际暴露的 Hindsight 工具接口。

### 常见接入形式

- **独立运行的 Hindsight 服务 + MCP Server（HTTP / SSE / Streamable HTTP 或本机 stdio 桥接）**：
  在宿主 MCP 配置（如 Claude Code `.mcp.json`、Codex `config.toml` 或 OpenCode `opencode.json`）中，与 `mineagent` 并列新增 `hindsight` 服务条目，并指向已启动的 Hindsight 实例地址（通常通过服务 URL 与凭据环境变量配置）。
- **记忆源互斥原则**：为某一 `worldId` 启用 Hindsight 作为主记忆后，不要同时向 `.mineagent/worlds/<worldId>/WORLD.md` 或宿主原生 `MEMORY.md` 写入同一份「当前目标」，防止多处状态互相覆盖。

---

## 2. 按世界分库（Memory Bank）约定

为了保证同名存档、备份存档与不同整合包之间绝对隔离，Hindsight 必须按 `worldId` 分库：

```text
bank_id = mineagent-<worldId>
```

例如，当 `pack_get_profile` 返回 `worldId: "ws_a81f29c3de42"` 时，对应的 Hindsight Memory Bank 为：

```text
mineagent-ws_a81f29c3de42
```

### 强约束

1. **先识别世界，再选库**：每次读写 Hindsight 前，必须先确认当前活动的 `pack_get_profile().worldId`，并核对当前连接已绑定到 `mineagent-<worldId>`，或在调用参数中显式传入对应 `bank_id`。
2. **禁止跨库默认回落**：若宿主配置的连接只绑定了固定单一 Bank 且无法按 `worldId` 切换或过滤，不得直接当作无隔离世界库写入；此时应降级为带 `[MineAgent][world:<worldId>]` 严格校验的线索模式或提示玩家改用工作区 `WORLD.md`。
3. **跨档复用边界**：仅玩家明确声明的全局偏好与附带精确 `(mcVersion, loader, modId, modVersion)` 的整合包机制可在跨档时参考（仍须按当前档 `recipe_lookup` 复核）；设施、坐标、库存、任务与当前目标严禁跨库复用。

---

## 3. 确定性当前档案与历史事件流配合方式

仅靠向量/BM25 语义检索拼装「现在做什么」容易被历史已取消计划干扰。推荐采用**双层结构**：

### 情况 A：同时具备文档读写（Document Upsert/Get）与事件记忆（Retain/Recall）

- **当前档案层（Document）**：在 `mineagent-<worldId>` 中维护固定文档（例如固定文档 ID `current-world-profile`），结构与 `WORLD.md` 核心字段对齐：
  - `存档标识`（`worldId` 与 `displayName`）
  - `已建设施`
  - `当前目标`
  - `暂缓事项`
  - `未解决问题`
  - `建设偏好`（含 `makeItemKey` 对应的 `recipeId`、`process`、`dataRevision`）
- **历史事件层（Retain / Recall）**：
  - 「现在做到哪了？」→ 直接读取确定性当前档案文档，不被旧检索结果覆盖。
  - 「为什么这样做？」「上次为什么换线？」→ 调用 `recall` 检索当前 `mineagent-<worldId>` 内的历史事件与因果说明。
  - 问题解决或计划变更时，先更新当前档案文档（移出旧问题/旧目标），再将变更原因 `retain` 到历史流中；同一轮多条变更尽量合并提交并保留可单独更正的粒度。

### 情况 B：当前 Hindsight MCP 仅暴露事件 `retain / recall`（无固定文档接口）

- 每次召回时必须在答复中**显式标明记录时间与不确定性**。
- **玩家当前对话中的最新明确决定**始终优先于历史召回摘要；已明确取消或完成的旧计划即使出现在召回结果中也不得重新当作当前目标。
- 对尚未经实时游戏工具核实的历史状态，表述为「上次你提到……」，不得冒充实时已验证事实。

---

## 4. 切档保护与服务离线/超时降级规则

### 切档保护

1. 收到 `SESSION_EXPIRED` 或 `pack_get_profile` 返回新的 `worldId` 时，立即丢弃上一世界尚未落盘的待写入内容、坐标和旧目标。
2. 严禁在重试时将世界 A 的待写入事件发送到世界 B 的 `mineagent-<worldId_B>` 库。
3. 当某次 `retain` 或文档更新因超时/断连导致**写入结果不明**时，恢复后必须先读取核对原世界 `mineagent-<worldId_A>` 的当前内容，确认未落盘且当前仍处于同一 `worldId` 后再决定是否重发。

### 服务离线、超时或未部署时的降级

- **不得阻断游戏查询**：继续正常调用 `pack_get_profile`、`world_get_player_context`、`recipe_lookup`、`storage_get_inventory`、`bom_calculate` 与 `quest_plan_path`。
- **禁止虚报保存成功**：只有在记忆写入工具明确返回成功时，才向玩家确认「已记录」；遇到服务离线（端口不可达 / 进程未启动）、超时或鉴权失败时，立即降级为**仅当前会话模式**。
- **明确告知玩家**：清楚说明当前记忆服务不可用或本次保存失败（例如「Hindsight 当前不可达，本轮计算与排查结论仅在当前对话有效，未能写入持久记忆」），待服务恢复并核对 `worldId` 后再补录。

---

## 5. 与自动游玩日志（`playlog_list` / `playlog_edit`）的配合

- Hindsight 作为主记忆源时，自动游玩日志按 `(worldId, sessionId)` 保存已确认的时长（不含单机暂停）、完成事项、故障原因与解决方法、任务变化及下次计划，避免写入原始对话、临时背包快照或连接配置。
- 游戏退出时若宿主未能响应通知或 Hindsight 暂不可达，退出事件仍会保留为 `pending_summary`；下次重连同一 `worldId` 后调用 `playlog_edit(action="save_summary")` 补总结，并在 Hindsight 恢复后按同一 `session:<sessionId>` 幂等补录到 `mineagent-<worldId>`。
