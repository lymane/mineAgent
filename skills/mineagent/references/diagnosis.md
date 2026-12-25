# 机器与产线故障排查参考

## 1. 能力边界与观察范围声明

排障前先核查 `pack_get_profile().capabilities`：

- 当前基础能力为 `player.state`、`recipes.query`、`storage.snapshot`、`quests.progress`；
- 连接 **MineAgent Bridge** 后提供 `world.inspect_block`（准星或坐标单方块读取）、`player.equipment`（结构化装备槽位、耐久、附魔）、`storage.nearby`（附近扫描）、`world.inspect_area` / `storage.regions`（区域设备清单与区域库存扫描），可选单机指令能力 `world.run_command`（`world_run_command`，仅私密单机且 `allowCommands: true` 时启用），以及客户端辅助 `ui.jei_bookmark`、`ui.highlight` 和可选地图能力 `ui.map_overlay`（JourneyMap API v2）、`ui.map_import`（MapFrontiers）；连接旧 AIM 时不含 Bridge 专属能力。
- 若仅具备 `world.inspect_block` 而缺失 `world.inspect_area`，只能依据单次单方块快照作答；目前仍无 `world.observe_diff` 跨刻自动对比能力。
- **能力缺失时的原则**：明确向玩家说明观察范围限制，依靠玩家现场描述或手动检查确认细节，绝不伪造未观测到的能量数值、管道状态或方块 NBT 读数。

## 1.5 单方块点查（`world_inspect_block`）与装备解读（`equipment`）

- **单方块点查与高亮定位**：不传 `x`/`y`/`z` 时读取客户端准星目标（含 `face` 与 `dimension`）；传坐标时三者须同时为整数（允许负坐标）。服务端校验维度、距离、区块加载状态（不强制加载）与当前方块 ID。如需在世界内标记目标位置，调用 `ui_highlight`（双箱标两半，默认 15 秒，可手动 `clear`）：可选 `seeThrough` 参数默认为 `true`（在保留前景清晰线框的同时隔墙透视显示，传 `false` 则仅按标准深度遮挡渲染），并保留完整生命周期自动清理（TTL 到期、切维度、登出/停服、开放局域网以及逐方块卸载/拆除/替换剔除）；高亮不可用时以文字说明坐标、方向和距离。
  - `targetFound: false`：按 `reason` 如实提示——`no_block_targeted`（准星落空，请重新瞄准）、`block_removed`（目标已被拆除，请重采）、`chunk_unloaded`（区块未加载）、`unknown_dimension`（未知维度）。
  - `skipped: true`：容器因 `ungenerated_loot_table`（未生成战利品）、`locked_container`（上锁）或不可安全读取实现被跳过，须明确告知 `skipReason`。
  - **原版机器与双箱**：
    - `double_chest`：以两半排序后的 `canonicalId` 与 `halves` 统一返回整箱内容，两侧查询一致；若另一半未加载（`partial: true`），注明不完整。
    - `furnace` / `blast_furnace` / `smoker`：读取 `input`、`fuel`、`output`、`outputFull`、`burnTimeRemaining`、`burnTimeTotal`、`cookProgress`、`cookTimeTotal`；缺失字段为 `null`（未知）。**不能仅凭一次静止快照断定整条产线故障**，先给出基于可观察事实的下一步检查建议（例如补燃料、清理输出槽）。
    - `hopper`：核对 `facing`、`enabled`、`redstoneLocked`、`transferCooldown`。
    - `dispenser` / `dropper`：核对 `facing`、`triggered` 与内容物。
    - `lever`：读取 `powered`、`facing` 与 `attachFace`。
    - 通用 Mod 容器：按 `itemViews` / `fluidViews` / `energyViews` 展示可见快照；`relation: "deduplicated"` 表示已去重共享视图，`unverified_distinct` 表示无法确认是否同一库存故分列展示。
- **装备读取（`world_get_player_context().equipment`）**：
  - 6 个固定槽位：`mainhand`、`offhand`、`head`、`chest`、`legs`、`feet`。
  - `mainhand` 通过 `hotbarSlot` 与 `referencesHotbarSlot: true` 引用选中快捷栏槽位，**与 `storage_get_inventory` 汇总时不得重复计数**。
  - 明确区分四种状态：`status: "empty"`（空槽）、`damageable: false`（无耐久属性，若 `unbreakable: true` 为不可破坏）、`status: "occupied"` 且 `damageable: true`（报告 `remainingDurability / maxDamage` 与 `enchantments`，指出最先需要维修的装备）、`status: "unreadable"`（读取失败或上游旧 AIM 不支持 `mc_equipment`）。

## 1.6 区域设备清单（`region_inspect`）

- **参数与前置**：必传同维度 `regionIds`（先调 `region_list` 确认无同名歧义）；可选 `deviceFilter`（`blockId` / `kind` / `category`: `"storage" | "machine" | "proxy_controller"`）、`page`（默认 0）、`limit`（1..100，默认 20）与 `cursor`。
- **先摘要后展开**：
  - `deviceSummary` 返回所选区域去重后的全量设备计数（按 `blockId`/`kind`/`category` 汇总）；`devices` 返回当前展示页明细（坐标、所属 `regionIds`、距离、`facing`、可读 `capabilities` 与 `adjacentDevices`）。
  - 区域扫描**仅扫描已加载区块内的方块实体**（不强制加载区块），普通方块（如圆石、线缆外壳等无 `BlockEntity` 的方块）由 `ordinaryBlocksNote` 说明不在区域扫描范围内，需使用 `world_inspect_block` 单点检查。
- **区分「位置相邻」与「已验证连通」（M8.2）**：
  - `adjacentDevices[].relation === "verified_connected"`：仅指成对双箱两半、原版漏斗/投掷器/发射器朝向对准可接收容器、或双方具备匹配 `ItemHandler`/`FluidHandler`/`EnergyStorage` 且至少一侧为可识别传输件（pipe/cable/duct/conduit/tube/bus/hopper/extractor/importer/exporter）的已验证连接。
  - `adjacentDevices[].relation === "position_adjacent"`：仅物理位置紧挨（如并排的两个普通箱子、或无传输连接的相邻机器），**不得当作已连通管道或已共享物流**。
- **新鲜度与后续动作**：
  - 每次查询按 `samplingWindow` 实时采样；当发生 `region_edit`、切维度、`/reload` 或世界退出时旧扫描游标立即失效，需重新扫描。
  - 对查到的机器或箱子，可直接用其 `positions` 调用 `ui_highlight`（带 `expectedBlockId`）、`world_inspect_block` 深查状态，或用 `region_edit(target="waypoint", action="create", ...)` 保存命名路标。

## 1.7 单机指令执行（`world_run_command`）与安全边界

- **前置与硬性单机边界**：仅在 `pack_get_profile().capabilities` 包含 `"world.run_command"`（宿主开启 `enableCommandTools` 且 Bridge `allowCommands: true`）时可用，且**严格限定私密单机存档**（客户端单机、非专用服、`!isPublished()`、`playerCount <= 1`）。一旦处于开放局域网、多人联机或专用服务端，立即被 `NOT_SINGLEPLAYER` 拦截，不得尝试绕过。
- **格式校验与无条件黑名单**：规范化会剥离首尾空白与至多 1 个前导 `/`；空串、`//...`、`/ ...`、`;`、控制字符或超长（>1024）均报 `INVALID_ARGUMENT`。以下高危管理/破坏单机边界指令被**无条件禁用**（即使玩家确认也不执行）：`publish`、`stop`、`op`、`deop`、`ban`、`ban-ip`、`pardon`、`pardon-ip`、`whitelist`、`kick`、`save-off`；且会穿透检查 `execute` 中所有 `run <subcommand>` 分支（如 `/execute ... run publish` 同样立即拒绝）。
- **两级执行边界**：
  - **Tier 1（`safe_whitelist` — 免逐次确认）**：仅限只读/安全运维指令：`reload`（无参）、`seed`（无参）、`list`（可选 `uuids`）、`time query ...`、只读 `gamerule <rule>`（单参数）、`difficulty`（无参）、`locate ...`、`tps` / `neoforge tps [dim]`。可直接调用 `world_run_command({ command, sessionId })` 执行。注意：`/reload` 会触发**异步数据包同步**（`dataRevision` 在后续服务器 Tick 推进），执行 `/reload` 后若要继续查配方或算料，须先重调 `pack_get_profile` 刷新 `dataRevision`。
  - **Tier 2（`confirmation_required` — 必须单次确认）**：其余所有合法指令（如 `/give`、`/setblock`、`/fill`、`/clone`、`/summon`、`/tp`、`/clear`、`/gamemode`、`/time set`、`/weather`、修改类 `/gamerule <rule> <val>`、`/difficulty <val>`、`/kill`、`/data`、`/execute`、`/ftbquests` 等）。执行流程必须严格遵守两步握手：
    1. 先调用 `world_run_command({ command, sessionId })`（不传 `confirmed: true`），工具不会执行指令，而是返回 `requiresConfirmation: true`、`confirmationToken`（120 秒有效，严格单次使用且绑定 `worldId`/`sessionId`/`normalizedCommand`）与 `impactSummary`；
    2. 向玩家清晰展示规范化后的指令与影响摘要，**获得玩家本次明确同意后**，再调用 `world_run_command({ command, sessionId, confirmed: true, confirmationToken })` 执行。严禁自行代玩家确认、严禁复用已消费令牌或将旧令牌替换给其他指令。

## 2. 证据分层与标注

分析故障时严格区分三类信息：

1. **实时工具读数**：来自 `world_get_player_context`（如 `gamePaused`、维度、坐标、`mainHand`、`lookingAt`）、`recipe_lookup`、`storage_get_inventory`。
2. **玩家观察现象**：玩家报告的异常现象及历史档案中记录的状态（引用记忆时标明「上次你提到……」）。
3. **待核实推测**：任何尚未经过玩家实测或实时工具验证的可能原因，必须显式标为**待核实**（例如「待核实：供电总额不足或线缆限流」）。

## 3. 标准非破坏性排查顺序

优先采用**只读观察与单变量隔离**，不先建议拆除或大改已有主产线：

1. **核对玩家与现场上下文**
   - 调用 `world_get_player_context` 确认 `gamePaused`（是否暂停）、`dimension`、`position`、`mainHand` 与 `lookingAt`。
2. **收敛现象与列出待核实假设**
   - 汇总当前现象与世界档案中已知相关设施（如已建台数、曾出现的并发问题），逐条列出**待核实**的可能根因。
3. **按顺序执行非破坏性排查**
   - **运行前提**：确认游戏未暂停（`gamePaused: false`）且机器与供能/物流区块均已加载；
   - **单台与多台并联隔离测试**：先只运行单台机器验证基础配置，再测试多台并发（例如「两台高炉一起开就跳电」时，先停一台试单台运行，区分单机配置错误与并发过载）；
   - **供电余量与线缆限流**：核对发电侧实时净余量、储能缓冲，以及线缆/接口的额定传输上限与电压等级是否被多机并联突破；
   - **配方、催化剂与原料核对**：调用 `recipe_lookup` 核对当前版本真实输入、催化剂（`catalyst`）、流体/能量需求及 `sourceNotes` 魔改说明；调用 `storage_get_inventory` 核对可见库存与 `omittedScopes`；
   - **输出仓与副产物堵塞**：检查主产物、概率副产物或废料输出口是否已满导致机器停机；
   - **红石与面配置**：检查红石控制模式（高电平/低电平/忽略）、面输入输出方向与过滤器设置。
4. **问题闭环与档案更新**
   - 若故障暂未定位，在世界档案 `- **未解决问题**` 保留现象与**待核实**标记；
   - 待玩家反馈排查结果并确认恢复后，在当前 `worldId` 档案中将该条目从 `- **未解决问题**` 移出（无其他问题时标为 `暂无已知问题`），同时把**已验证原因**（如「线缆限流，换线后恢复」）连同变更时间写入 `## 历史记录`。
