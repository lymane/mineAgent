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
2. 结合 `storage_get_inventory` 或 `bom_calculate` 确认关键材料与前置产线缺口（已划定基地分区时优先传入 `scope`/`inventoryScope="regions"` 与 `regionIds`，按需加 `includePlayer: true` 并核对 `uncertainty`）；
3. 核对当前世界档案中的已建设施、暂缓事项与未解决问题（例如优先解决既有供电故障，再展开被暂缓的进阶产线）。

## 5. 三维分区、路标与地图联动规划

- **分区与路标管理（`region_list` / `region_edit`）**：
  - 区域与路标持久化在 Advisor 按 `worldId` 隔离的 `regions.json` 中，支持长方体（`cornerA`/`cornerB`）与 X-Z 多边形加 `minY`/`maxY`；坐标按方块向下取整（如 `-10.2 -> -11`），长方体两端包含，多边形按方块中心点 `(x+0.5, z+0.5)` 判定边界内或边界上；拒绝自交、零面积、跨维度和超出世界高度范围。
  - 每次 `region_edit` 必须携带当前 `expectedRevision`；遇到 `CONFLICT`（版本冲突或 `saveFingerprint` 变化）时禁止按同名自动合并，须向玩家展示 `unmergedMatchingArchives` 并经明确确认后才执行 `confirm_fingerprint` 或 `reset_archive`；遇到 `CORRUPT_DATA` 时保留原文件并如实报告路径与恢复方式。
  - 允许同名区域与重叠楼层（例如 `Y=56..65` 与 `Y=66..75`）；遇到同名（`ambiguousNames`）时，先列出维度、Y 范围与包围盒坐标让玩家确认 `id` 后再扫描或算料。
  - 路标可手动指定坐标，也可传 `fromPlayerPosition: true` 或 `fromCrosshair: true` 从玩家当前位置/准星已查方块直接创建。
- **地图联动与无地图降级（`ui_map_overlay` / `ui_highlight`）**：
  - `ui_map_overlay(action="import_frontiers")` 为只读导入接口（需 `ui.map_import`），读取 MapFrontiers 圈选列表后由玩家确认再写入 `region_edit`，不改写 MapFrontiers 磁盘数据；`action="show" | "clear"`（需 `ui.map_overlay`）在 JourneyMap 回显区域（带 `[Y min..max]` 标签，可传 `activeFloorY` 筛选叠层）与路标，清理时仅清除 `modId="mineagent"` 图层。
  - 当地图 Mod 未安装导致 `ui.map_overlay` 返回 `CAPABILITY_UNAVAILABLE` 时（M7.5 无地图路径），坐标/两角点划区、`region_inspect` 与 `bom_calculate` 仍完全可用，并改用 `ui_highlight` 标出区域角点或路标位置。

## 6. 私人任务线（FTB Quests MineAgent 专属章节）

### 归属与隔离原则（方案 A）

- **唯一进度源**：任务定义、依赖、展示与完成状态统一由 **FTB Quests** 管理。MineAgent 绝不另存一份可独立更新的清单、进度或验收规则；继续任务时重新调用 `quest_plan_path` 或 `quest_private_manage(action="get")` 读取当前存档的 FTB 实时进度。
- **按存档隔离**：Bridge 将专属章节定义保存在当前存档目录 `<saveDir>/mineagent/private_quests.json`（不含进度），在世界启动与 `/ftbquests reload` 后运行时动态挂载到内存；队伍进度由 FTB 原生保存在 `<saveDir>/ftbquests/<team-uuid>.snbt`。**不会修改原整合包任务，也不会在常规游玩时向全局 `config/ftbquests/quests/` 写入文件**。
- **已知边界**：
  - 外部 Agent/Advisor 离线期间，玩家仍可在 FTB Quests 中正常查看、自动完成 `item` 任务和手动勾选 `checkmark` 任务；
  - 若从整合包卸载 MineAgent Bridge Mod 本身，专属章节不会在 FTB 中显示（不损坏原整合包或存档）；
  - 若玩家主动开启 `/ftbquests editing_mode` 并手动执行保存，FTB 原生 `saveNow()` 仍可能把内存中的所有章节写回全局目录，因此请避免在编辑模式下手动保存专属章节。
- **缺少 FTB 降级**：若 `pack_get_profile().capabilities` 不含 `"quests.private"`（或 `quest_private_manage` 返回 `CAPABILITY_UNAVAILABLE`），明确告知玩家当前缺少 FTB Quests 或私人任务写入能力，改为在对话中提供步骤规划建议。

### 任务拆分与描述规范（`quest_private_manage(action="upsert")`）

- **可被 FTB 原生自动检测的目标**：使用 `type: "item"`（默认 `consumeItems: false`，仅检测不消耗），由 FTB 自动完成（如「获得 64 个钻石」）。
- **无法由 FTB 直接判断的目标**：放进同一专属章节，使用 `type: "checkmark"`，且**必须**在 `description` 中写明可观察的验收条件，方便玩家自行勾选。
- **幂等防重与原任务前置**：调用前先用 `quest_plan_path` 确认当前进度与原整合包任务 ID；为每条私人任务提供稳定的 `key`，可引用原整合包任务 ID 作为 `dependencies` 并保留 `dependencyMode: "all" | "any"`；重试时复用同一专属章节与现有 ID。

示例任务描述：

> **搭建自动化钻石生产线**（Checkmark）
>
> 无需手动操作即可生产，钻石自动进入 ME 网络，连续运行 5 分钟无堵塞。可请求 MineAgent 协助检查，也可自行确认完成。

### 产线验收与安全代勾（两步确认 + 回读）

当玩家问「产线完成了吗」或请求协助勾选时：

1. **先读描述（只读）**：调用 `quest_private_manage(action="get")` 或 `quest_plan_path(privateOnly=true)` 读取验收条件，**查看与检查本身绝不改变进度**。
2. **逐条取证**：按条件调用 `region_inspect`、`world_inspect_block`、`storage_get_inventory`、`storage_network_list`、`storage_network_jobs` 等可用工具核实，并如实分列：
   - **已核实的事实**（`evidenceSummary`）；
   - **仍需玩家检查的部分**（`unverifiedChecks`）。
   - *特别注意*：仅看到库存里有钻石，**不能**证明产线正在无人值守持续生产或连续运行 5 分钟无堵塞。
3. **证据不足 / 未同意 / 非 Checkmark / 原整合包任务**：不代勾，交由玩家在 FTB Quests 中自行勾选。
4. **证据充分且明确同意**：先调用 `quest_private_manage(action="complete_checkmark", questId=..., evidenceSummary=[...], unverifiedChecks=[])` 取得单次 `confirmationToken`（绑定当前任务定义 `definitionHash`、验收条件与证据；任意变更都会使旧令牌失效）；向玩家展示核实结果并获得明确同意后，再携 `playerConfirmed: true` 与该令牌执行。Advisor 会强制回读 FTB 进度，确认仅指定任务完成且其他任务未受影响。
5. **变更与损坏保护**：更新私人任务时实质改变验收目标会分配新任务 ID、不错误继承旧完成状态；纯文案调整（如 `subtitle`、空白/句末标点或 `item` 任务仅改标题）保留原 ID 与进度。若存档内 `private_quests.json` 损坏或不可读，Bridge 会拒绝写入（`CONFLICT`）并保留原文件等待修复或手动删除。若整合包更新导致原物品或前置 ID 缺失，Bridge 会保留原定义、标示警告并阻止误完成/无条件解锁。
