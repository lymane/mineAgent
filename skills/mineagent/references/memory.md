# 记忆管理与世界档案参考

## 1. 单一主记忆源原则

每个 `worldId` 仅选定**一个**主记录入口，避免工作区文件、宿主原生记忆与记忆 MCP 同时写入造成「当前目标」互相冲突。首次进入某世界或切换宿主环境时，按宿主实际可用能力与玩家偏好选定主入口并贯穿使用。

## 2. 四级记忆能力矩阵

按宿主实际暴露的工具选择最可靠的一级：

| 级别 | 可用能力 | 使用规则与校验要求 |
| --- | --- | --- |
| **L1 · 宿主原生记忆** | 宿主内置项目或用户记忆（如 Claude Code 项目 `MEMORY.md`、Codex 记忆） | 优先使用支持项目/路径隔离的原生记忆。若宿主仅提供平铺记忆或文本标签，每条记录必须附带 `[MineAgent][world:<worldId>]` 标识；召回后逐条校验 `worldId`，非当前世界或来源不明的记录跳过。若宿主仅有全局模糊自动记忆，检索结果仅作线索，关键目标须向玩家核实后再采信。 |
| **L2 · Hindsight 或其他记忆 MCP** | 宿主挂载的外部记忆 MCP 服务 | 先识别宿主实际暴露的工具名（不假设固定名称）。使用 Hindsight 时按 `mineagent-<worldId>` 分库（Bank），每次读写前确认当前连接已绑定或参数中显式传入对应 `bank_id`。若同时支持文档读写（Document get/upsert）与历史流（retain/recall），按「确定性当前档案 + 历史事件流」双层维护；若仅支持事件/语义检索，答复中的旧计划与旧状态必须标明记录时间与不确定性，并以玩家最新明确表态为准。 |
| **L3 · 工作区文件读写** | 宿主具备可写工作区文件工具（Read/Write/Edit） | 在宿主可写工作区内维护 `.mineagent/worlds/<worldId>/WORLD.md`。**每次更新前必先读取原文**，核对文件标题与 `- **存档标识**` 中的 `worldId` 是否与实时 `pack_get_profile().worldId` 一致（防止玩家手工复制存档目录导致串档）；若不一致，立即停止写入并请玩家确认目标归属。更新时仅修改受影响条目并保留玩家手动编辑的文字与自定义小节。 |
| **L4 · 仅当前会话 / 异常降级** | 仅对话模式、记忆工具未授权、或记忆服务不可达 / 归属不明 | 仅依据当前对话与实时游戏 MCP 工具作答，不做任何持久写入尝试。明确向玩家说明本轮记录未持久化保存（或保存失败原因）；待服务恢复后，先读取核对原档案的 `worldId` 与现有状态，再决定是否补录。 |

## 3. `.mineagent/worlds/<worldId>/WORLD.md` 标准格式

工作区文件模式下，每个存档对应一个独立目录与档案文件：`.mineagent/worlds/<worldId>/WORLD.md`。

```markdown
# <基地或存档显示名> · <worldId>

- **存档标识**：`<worldId>`（`<displayName>`）
- **已建设施**：<设施名称、数量、所在维度/坐标或玩家原描述、状态说明>
- **当前目标**：<玩家当前明确推进的主目标>
- **暂缓事项**：<暂缓的计划或「无」>
- **未解决问题**：<待排查/待解决的问题（未实测验证的可能原因标为「待核实」），或「暂无已知问题」>
- **建设偏好**：<持久配方偏好（含 itemKey、recipeId、process、dataRevision）及产线约束，或「待了解」>

## 历史记录

- [<日期或会话标识>] <已关闭的问题、已完成目标、拆除/变更及已验证原因>
```

### 双层回答与状态流转约束

1. **「现在做到哪了？」** 直接读取并依据顶部核心 5 项（`- **已建设施**` 到 `- **建设偏好**`）回答，不从历史片段中打捞已结束的旧目标替代当前目标。
2. **「为什么这样做？」** 检索 `## 历史记录`（或 Hindsight 历史事件流）解释背景、决策与已验证原因，并标明已知时间与依据。
3. **关闭旧问题与旧计划**：问题解决或计划完成/取消时，必须将其从 `- **未解决问题**` / `- **暂缓事项**` 中移出（无剩余项时写为 `暂无已知问题` / `无`），并将结果与已验证原因写入 `## 历史记录`，防止后续被误当成活跃任务。
4. **同轮多变更提交**：一句话包含多项永久事实时（如同时建成设施、标出待核实问题、暂缓另一目标），合并到同一次档案更新中提交，但各要点分条目写清，保持后续可单独更正的粒度。
5. **同路径重建或复制**：若同一 `worldId` 目录下的档案与玩家实际存档不符（例如重开新档覆盖了原存档路径），停止沿用旧档案内容，待玩家确认后新建或重置。

## 4. 更正误报 vs 真实拆除

- **更正误报**（如「上次说错了，高炉其实只有一台」）：
  - 直接将 `- **已建设施**` 中的当前数量更正为正确值，可标注为「按玩家更正」或修正原历史条目的笔误。
  - 保持记录真实，不伪造不存在的建造或拆除事件。
- **真实拆除/变更**（如「昨天拆了一台高炉」）：
  - 将 `- **已建设施**` 中的当前数量更新为最新值。
  - 在 `## 历史记录` 追加一条带时间标识的真实拆除记录与原因。

## 5. 写入异常与恢复规范

- **写前确认**：只写入已经确认属于当前 `worldId` 的事实；临时算料、背包快照、假设讨论及玩家声明「别记」的内容一律不落盘。
- **写后确认**：仅当持久化工具明确返回成功时，才向玩家确认「已记录」。写入超时或返回错误时，先重新读取原档案核对是否已生效；仅在确认未生效且当前活跃 `worldId` 未变时执行补写。
- **切档隔离**：一旦 `pack_get_profile` 返回新 `worldId` 或发生 `SESSION_EXPIRED` 且检测到切档，立即清空旧世界待写队列；在任何情况下，世界 A 的待写记录不得写入世界 B。

## 6. 跨档复用边界

- **允许跨档参考并复核**：
  - 玩家明确声明的全局风格/操作偏好（如回答格式、自动化倾向）；
  - 附带精确版本元信息 `(mcVersion, loader, modId, modVersion)` 的整合包机制知识。
  - 上述内容带入新档前，仍须用新档的 `pack_get_profile` 与 `recipe_lookup` 复核版本和魔改是否一致。
- **严格限定单一 `worldId`**：
  - 已建设施、基地坐标与维度、实时库存、任务进度、当前目标、暂缓事项、未解决问题以及世界级 `- **建设偏好**`。

## 7. 自动游玩日志与会话生命周期（`playlog_list` / `playlog_edit`）

Advisor 在每个世界独立目录中维护 `.mineagent/worlds/<worldId>/playlog.json`（默认位于 `~/.mineagent/worlds/<worldId>/playlog.json`，与 `regions.json`、`networks.json` 并存），只做**按会话归档的游玩日志**，不取代单一主记忆源，也不另存一份会与 `WORLD.md` 冲突的「当前目标」。

### 会话起止与暂停计时口径

- **起止识别**：Bridge 在 `ServerStartedEvent` 开启会话（仅私密单机），在 `ServerStoppingEvent` 原子写出 `ended_normal` 事件后再清理状态、撤销 `active.json` 并 `detach`。短暂断线重连、`TIMEOUT`、`/reload`（仅递增 `dataRevision`）和单纯玩家登出事件均**不会提前结算会话**。
- **计时口径（`exclude_singleplayer_pause`）**：单机按 Esc 暂停期间不计入有效游玩时长；记录同时保留 `wallDurationSeconds`（总墙钟时长）、`pausedSeconds`（单机暂停时长）与 `activePlaySeconds`（有效游玩时长）。
- **正常退出 vs 异常退出**：
  - 收到 `ended_normal`：进入 `pending_summary`（`exitKind: "normal_exit"`、`endTimeUncertain: false`），结束时间与时长明确。
  - 游戏崩溃/强杀缺少结束事件：下次重连新会话时自动将遗留 `active` 转为 `pending_summary`（`exitKind: "abnormal_exit"`、`endedAt: null`、`endTimeUncertain: true`），向玩家说明结束时间不确定（可附 `lastHeartbeatAt`）。

### 自动触发与离线补总结

- **正常退出通知与离线保存**：Bridge 写出 `ended_normal` 后，运行中的 Advisor 会通过 MCP logging notification（`mineagent-playlog` / `playlog_pending_summary`）尝试通知宿主发起总结（仅后台摄取 `ended_normal` / `openedToLan`，不会用旧缓存 `sessionId` 将新开活跃会话误判为异常退出）。若此时 Bridge 已撤销连接（离线），宿主可直接凭已核实的 `{ worldId, targetSessionId }` 调用 `playlog_list` 与 `playlog_edit(action="save_summary"|"skip")` 立即完成落盘（返回 `offlineMode: true`；离线模式下仍拒绝 `note` 与跨档操作）。
- **宿主无法主动唤起或退出时助手未启动**：Bridge 的事件文件持久保留在 `sessionsDir`（默认 `~/.mineagent/sessions/session-<worldSessionId>.json`；若 Bridge 使用 `-Dmineagent.sessionsDir` 覆盖，会通过 `active.json` 与 `mc_status.session.sessionsDir` 自动与 Advisor 对齐）。下次进入同一存档调用 `pack_get_profile` 时，Advisor 会自动摄取该事件并在 `data.playLog.pendingSummaryCount` 中提示，Agent 随后调用 `playlog_list(status="pending_summary")` 读取已保存的草稿、时长与任务变化，再调用 `playlog_edit(action="save_summary")` 补总结一次。
- **状态区分与去重**：严格区分 `active`（游玩中）、`pending_summary`（待总结）、`saved`（已保存）和 `skipped`（已按「别记」跳过或开放局域网后退役 `opened_to_lan`）。按 `(worldId, sessionId)` 严格去重，重复结束通知不会把 `saved` 回退为 `pending_summary`，重复 `save_summary` 返回 `duplicate: true`。

### 与单一主记忆源和「别记」的边界

- **主记忆源兼容**：`save_summary` 返回的 `worldArchiveMarkdownLine` 含 `[session:<sessionId>]` 标识，可按 `mergePlayLogIntoWorldMarkdown` 语义幂等追加到 `WORLD.md` 的 `## 历史记录`（保留玩家手动编辑的头部字段与自定义小节）。
- **任务进度变化**：有 FTB Quests / LYM-13 任务进度时自动带入 `newlyCompleted`（保留 64 位字符串 ID，并剥离原始 MC 颜色格式码）；无任务 Mod 时 `questProgress.available: false` 仍可正常记录进展、故障处理、遗留问题和下一步。
- **禁止保存的内容**：`playlog_edit` 对 `note`、`summary`、`issuesResolved`、`openIssues`、`nextSteps` 以及 `questProgress`（含 `teamName`、`note`、任务标题/章节）统一拒绝写入令牌（`Bearer ...`）、连接配置文件名（`mineagent.json`、`active.json`）、本地端点地址、原始背包快照和多轮原始对话转录。
- **「别记」约定与目标选择规则**：玩家明确说「别记」时，不记录草稿也不保存总结。在线调用 `playlog_edit(action="skip", reason="user_do_not_record")` 且省略 `targetSessionId` 时，**固定只清空并跳过当前活跃会话**，不会误清任何历史 `pending_summary`；若需跳过某条历史待总结，必须显式传入 `targetSessionId`（离线时也必须显式传入 `targetSessionId`）。开放局域网（`openedToLan: true`）后，已存档的该活跃会话会被退役为 `skipped (opened_to_lan)` 并清空草稿。
