# 发展规划与任务依赖参考

## 1. `quest_plan_path` 调用策略

先核对 `pack_get_profile().capabilities` 是否包含 `"quests.progress"`；确认存在且已持有有效 `sessionId` 后再按需过滤调用：

- **查当前可推进任务**（「现在能做什么 / 下一步推进哪条线」）：传入 `frontierOnly: true`（仅返回 `unlocked && !completed` 的前沿节点），可配合 `chapter` 限定目标章节。
- **查特定目标的前置闭包**（「做某任务之前还要完成什么」）：传入 `targetQuestId`，工具会沿 `dependencies` 递归返回目标及其全部传递前置节点；可同时叠加 `chapter` 或 `frontierOnly`。
- **读取全貌概览**：不传过滤条件读取全量节点与 `totalNodeCount`，但对大模型输出应聚焦未完成主线而非罗列全部已完成节点。

### Java long 字符串 ID 规则

任务节点的 `id` 与 `dependencies` 均为 64 位 Java long 字符串（例如 `"7382910485719283746"`），超出 JavaScript `Number.MAX_SAFE_INTEGER` 精度上限。传参 `targetQuestId`、比对节点关系及向玩家展示 ID 时**必须始终保持原始字符串**，禁止转换为 JS `Number`、做数值运算或截断近似。

## 2. `dependencyMode` 分支决策（`all` vs `any`）

| `dependencyMode` | 语义 | 规划与推荐方式 |
| --- | --- | --- |
| `"all"` | 必须完成全部列出前置才能解锁 | 汇总全部未完成前置节点取并集，结合库存与配方按前置顺序排出推进步骤。 |
| `"any"` | 多选一前置，完成任意一条分支即可解锁 | 分别评估各分支的新增未完成节点数、当前世界已有设施（来自世界档案）以及实时材料/配方缺口，**推荐性价比最高的一条分支并说明取舍理由**，不把多条可选分支全部叠加为必做清单。 |

## 3. 无任务 Mod 与空任务列表降级

遇到以下任一情况时，立即切换至**通用规划起步流程**：

1. `pack_get_profile.capabilities` 不含 `"quests.progress"`；
2. `quest_plan_path` 返回 `CAPABILITY_UNAVAILABLE` 或 `NOT_FOUND`；
3. `quest_plan_path` 成功返回，但 `nodes` 为空数组（`nodes: []`，例如新档或 `same-name-alt` 场景）。

**通用规划起步动作**：
- 严格基于当前 `worldId` 的世界档案（若档案为空，则结合玩家本轮表述的目标）起步，不混用其他存档的任务进度或旧目标；
- 依次调用 `world_get_player_context`（核对维度/所在位置/手持物品）、`storage_get_inventory`（了解可用物资与 `omittedScopes`）与 `recipe_lookup` / `bom_calculate`（核查关键机器配方与材料缺口），给出可执行下一步。

## 4. 推荐建造前的强制核对

向玩家建议建造任何新机器、发电设备或产线之前，必须完成三项核对：
1. 调用 `recipe_lookup` 验证当前版本实际生效配方（注意 `sourceNotes` 魔改与前置机器/催化剂）；
2. 结合 `storage_get_inventory` 或 `bom_calculate` 确认关键材料与前置产线缺口；
3. 核对当前世界档案中的已建设施、暂缓事项与未解决问题（例如优先解决既有供电故障，再展开被暂缓的进阶产线）。
