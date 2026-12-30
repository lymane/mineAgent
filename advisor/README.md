# MineAgent Advisor (TypeScript MCP 服务)

Advisor 是 MineAgent 的 MCP 编排与算料服务层，所有游戏数据源均通过 `GameDataSource` 抽象接口解耦，支持 `mock`、`aim`（旧 AIM）与 `bridge`（自研 `mineagent-bridge`）三种模式。

> 当前状态：**v0.6 核心流程已通过离线测试（175/175）及 ATM10 Sky 副本实机复测（`LYM-2` / `LYM-3`）**，剩余边界项见 Linear 文档 `v0.6-verification`（用 Linear MCP 的 `list_documents` 搜索，再用 `get_document` 读取）。

---

## 目录结构

- `src/contracts.ts`：统一数据契约（`DataEnvelope`、`Capability`、`READ_ONLY_TOOL_NAMES`、`LOCAL_ARCHIVE_TOOL_NAMES`、`CLIENT_UI_TOOL_NAMES`、`COMMAND_TOOL_NAMES`、`PATTERN_OUTPUTTER_TOOL_NAMES`）
- `src/errors.ts`：统一错误码（`CAPABILITY_UNAVAILABLE`、`SESSION_EXPIRED`、`NOT_SINGLEPLAYER`、`BRIDGE_OFFLINE`、`TIMEOUT`、`INVALID_ARGUMENT`、`NOT_FOUND`、`CONFLICT`、`CORRUPT_DATA`）
- `src/workspace.ts`：按 `instancePath + savePath + saveFingerprint` 哈希隔离的 `worldId` 计算与 `RecipePreferenceStore`
- `src/regions.ts`：三维区域（长方体 / X-Z 多边形+Y 范围）与路标的几何校验、按存档串行更新、`expectedRevision` 乐观并发、原子写入、损坏保留及 `saveFingerprint` 隔离存储（`RegionStore`）
- `src/inventory-scope.ts`：供 `storage_get_inventory` 与 `bom_calculate` 共用的库存范围校验、参数兼容性检查、`ItemStack` 合并与 `omittedScopeReasons` 构造
- `src/networks.ts`：按 `worldId` 隔离的存储网络别名管理与网络发现辅助
- `src/pattern-gaps.ts`：ME 样板缺口分析、合成/处理样板区分与多路线 `routeChoices` 排序（复用 `bom.ts` 的 `rankBomRecipes`）
- `src/bom.ts`：递归 BOM 算料核心（批量取整、余量复用、共享库存、催化剂、概率副产物、循环检测、未知库存、默认配方分层与多级展开链代价启发式、`preferredRecipes` 覆盖与回退说明）
- `src/mock-data-source.ts`：Mock 数据源（覆盖 `default`、`same-name-alt`、`same-name-alt-save`、`no-quests`、`lan-open` 及夹具场景）
- `src/aim-mcp-data-source.ts`：真实上游数据源（支持 `bridge` / `aim` / `auto` 模式、多批扫描排空与显式游标透传、FTB Quests SNBT 依赖合并、`level.dat` 指纹提取、AE2/样板输出器/指令桥接与 `/reload` 超时控制）
- `src/advisor-service.ts`：参谋服务编排层（统一 `worldId`/`sessionId`/`dataRevision` 校验、库存选择、区域扫描、BOM 启发式选路、网络巡检、单机两级指令门控与 `pattern_outputter` 编排）
- `src/mcp-server.ts`：基于 `@modelcontextprotocol/sdk` 的 stdio MCP 入口与 JSON Schema 参数校验
- `test/*.test.ts`：基于 `node:test` 的单元、Mock 与 Bridge 夹具测试（`m4-regression`、`m5`–`m12`、`bom`、`v04-bugfixes-command`、`v04-challenger-regression` 等，共 175 用例 / 43 suites）

---

## MCP 工具清单（共 18 个）

### 只读查询工具（`READ_ONLY_TOOL_NAMES`，12 个，默认暴露）

| 工具名 | 作用 | 依赖能力 |
| --- | --- | --- |
| `pack_get_profile` | 获取 `worldId`、`sessionId`、`dataRevision`、模组列表、维度高度边界与可用 `capabilities` | 基础必需 |
| `world_get_player_context` | 读取玩家维度、坐标、主手、准星目标、`gamePaused` 与可选 `equipment` 槽位 | `player.state`（装备需 `player.equipment`） |
| `world_inspect_block` | 只读点查准星或指定整数坐标方块、原版机器状态与多面能力去重视图 | `world.inspect_block` |
| `recipe_lookup` | 按物品 ID 或本地化名称分页查询生效配方（绑定 `dataRevision`） | `recipes.query` |
| `storage_get_inventory` | 读取随身（`player_inventory`）、附近（`nearby`）、指定区域（`regions`）或 AE2 网络去重库存与覆盖信息 | `storage.snapshot` / `storage.nearby` / `storage.regions` / `storage.ae2` |
| `storage_network_list` | 发现主/子存储网络与供电、频道、节点概况，支持绑定/删除按世界隔离的别名 | `storage.ae2` / `storage.rs` |
| `storage_network_patterns` | 列出网络已有样板，或对目标执行 `analyze_gaps` 缺口分析（复用 BOM 排序） | `storage.patterns` |
| `storage_network_jobs` | 巡检活跃/阻塞合成任务及可疑样板供应器坐标 | `storage.crafting_jobs` |
| `bom_calculate` | 递归 BOM 算料（多级默认配方启发式），支持 `inventoryScope="regions"`、`regionIds`、`includePlayer`、`preferredRecipes` 与不确定性分级 | `recipes.query`（开启库存时另需对应存储能力） |
| `quest_plan_path` | 查询队伍 FTB Quests 进度、前置闭包与 `all`/`any` 分支（Java long ID 保持字符串） | `quests.progress` |
| `region_list` | 查询当前存档 `regions.json` 中的三维区域、路标、同名歧义提示与未合并指纹档案 | Advisor 本地档案（仅需活跃会话） |
| `region_inspect` | 对同维度 `regionIds` 执行分片预算的方块实体扫描，输出 `deviceSummary`、分页 `devices` 与连通关系 | `world.inspect_area` |

### 本地工作区档案工具（`LOCAL_ARCHIVE_TOOL_NAMES`，1 个，默认暴露，不改动游戏存档）

| 工具名 | 作用 | 并发与隔离保护 |
| --- | --- | --- |
| `region_edit` | 创建/更新/删除三维区域与路标（支持 `fromPlayerPosition` / `fromCrosshair`），或显式确认 `confirm_fingerprint` / `reset_archive` | 必传 `expectedRevision`；按存档串行写；`saveFingerprint` 变化拒绝按同名自动合并 |

### 客户端 UI 工具（`CLIENT_UI_TOOL_NAMES`，3 个，受 `MINEAGENT_ENABLE_UI_TOOLS` 控制）

| 工具名 | 作用 | 依赖能力与回退 |
| --- | --- | --- |
| `ui_jei_bookmark` | 在 JEI 书签栏添加或移除配方/物品 | `ui.jei_bookmark` |
| `ui_highlight` | 在世界空间绘制限时线框（双箱两半、目标失效校验，默认 15 秒） | `ui.highlight`（不可用时文本播报坐标） |
| `ui_map_overlay` | `show` / `clear`（JourneyMap 仅清理 `modId=mineagent` 图层）或 `import_frontiers`（MapFrontiers 只读导入） | `ui.map_overlay` / `ui.map_import`（缺失时由 `ui_highlight` 回退定位） |

### 单机指令工具（`COMMAND_TOOL_NAMES`，1 个，受 `MINEAGENT_ENABLE_COMMAND_TOOLS` 控制）

| 工具名 | 作用 | 安全边界 |
| --- | --- | --- |
| `world_run_command` | 仅限私人单机两级指令执行：Tier 1 白名单直执（如 `/reload`），Tier 2 需单次绑定指令的 `confirmationToken` | 依赖 `world.run_command`；非单机/局域网或命中黑名单立即拒绝 |

### ME 样板输出器工具（`PATTERN_OUTPUTTER_TOOL_NAMES`，1 个，`bridge` 模式下启用）

| 工具名 | 作用 | 依赖能力与确认流 |
| --- | --- | --- |
| `pattern_outputter` | 执行 `list` / `preview` / `confirm` / `stop` / `status`；多路线时返回 `routeSelectionRequired` 与 `routeChoices`，选定 `selectedRecipeIds` 后保留无歧义中间配方 | 依赖 `storage.pattern_outputter`（仅私密单机）；必须先 `preview` 经确认后再 `confirm` |

---

## 能力矩阵

| 能力标志 | `mock` | 旧 AIM (`aim`) | Bridge v0.6 (`bridge`) | 缺失时表现 |
| --- | :---: | :---: | :---: | --- |
| `player.state` | ✅ | ✅ | ✅ | `CAPABILITY_UNAVAILABLE` |
| `player.equipment` | ✅ | ❌ | ✅ | `world_get_player_context` 仍可用，`equipment` 标不可用 |
| `recipes.query` | ✅ | ✅ | ✅ | `CAPABILITY_UNAVAILABLE` |
| `storage.snapshot` | ✅ | ✅ | ✅ | `CAPABILITY_UNAVAILABLE` |
| `storage.nearby` | ✅ | ❌ | ✅ | `scope="nearby"` 返回 `CAPABILITY_UNAVAILABLE` |
| `storage.regions` | ✅ | ❌ | ✅ | `scope="regions"` 返回 `CAPABILITY_UNAVAILABLE` |
| `storage.ae2` | 视场景 | ❌ | 装 AE2 时 | `storage_network_list` 返回 `CAPABILITY_UNAVAILABLE` |
| `storage.rs` | ❌ | ❌ | 装 RS2 时 | 预留契约，缺失时忽略 RS2 |
| `storage.patterns` | 视场景 | ❌ | 装 AE2 时 | `storage_network_patterns` 返回 `CAPABILITY_UNAVAILABLE` |
| `storage.crafting_jobs` | 视场景 | ❌ | 装 AE2 时 | `storage_network_jobs` 返回 `CAPABILITY_UNAVAILABLE` |
| `storage.pattern_outputter` | ❌ | ❌ | 装 AE2 时（仅私密单机） | `pattern_outputter` 返回 `CAPABILITY_UNAVAILABLE` |
| `quests.progress` | 视场景 | 装 Mod 时 | 装 Mod 时 | `quest_plan_path` 返回 `CAPABILITY_UNAVAILABLE` |
| `world.inspect_block` | ✅ | ❌ | ✅ | `world_inspect_block` 返回 `CAPABILITY_UNAVAILABLE` |
| `world.inspect_area` | ✅ | ❌ | ✅ | `region_inspect` 返回 `CAPABILITY_UNAVAILABLE` |
| `world.observe_diff` | ❌ | ❌ | ❌ | 暂无跨刻自动对比能力 |
| `world.run_command` | 需显式启用 | ❌ | ✅（仅私密单机） | `world_run_command` 返回 `CAPABILITY_UNAVAILABLE` |
| `ui.jei_bookmark` | ✅（需开 UI） | ❌ | 装 JEI 时 | `ui_jei_bookmark` 返回 `CAPABILITY_UNAVAILABLE` |
| `ui.highlight` | ✅（需开 UI） | ❌ | ✅ | 退回文本播报坐标与距离 |
| `ui.map_overlay` | ✅（需开 UI） | ❌ | 装 JourneyMap 且就绪时 | 退回坐标输入 + `ui_highlight` |
| `ui.map_import` | ✅（需开 UI） | ❌ | 装 MapFrontiers 且就绪时 | `action="import_frontiers"` 返回 `CAPABILITY_UNAVAILABLE` |

> 说明：即使处于缺少 AE2 / 区域扫描 / 地图 Mod 的环境中，`region_list` 与 `region_edit` 仍可正常维护本地世界分区与路标；Bridge 缺少对应可选工具时，`pack_get_profile` 会自动省略对应能力而不崩溃。

---

## 启动方式与环境变量

### 本地构建与测试

~~~powershell
cd advisor
pnpm install
pnpm test
~~~

### 环境变量一览

| 变量名 | 默认值 | 说明 |
| --- | --- | --- |
| `MINEAGENT_DATA_SOURCE` | `mock` | 数据源模式：`mock`、`aim`、`bridge`（兼容别名 `native_bridge`） |
| `MINEAGENT_MOCK_SCENARIO` | `default` | `mock` 模式场景：`default`、`same-name-alt`、`same-name-alt-save`、`no-quests`、`lan-open` |
| `MINEAGENT_WORKSPACE_DIR` | `~/.mineagent/worlds` | Advisor 本地世界工作区根目录（存放 `<worldId>/regions.json`） |
| `MINEAGENT_ENABLE_UI_TOOLS` | `bridge`/`aim` 为 `true`，`mock` 为 `false` | 显式设为 `true`/`1` 或 `false`/`0` 控制是否暴露 `CLIENT_UI_TOOL_NAMES` |
| `MINEAGENT_ENABLE_COMMAND_TOOLS` | `bridge` 为 `true`，其余为 `false` | 显式设为 `true`/`1` 或 `false`/`0` 控制是否暴露 `COMMAND_TOOL_NAMES`（`world_run_command`） |
| `MINEAGENT_BRIDGE_URL` / `MINEAGENT_AIM_URL` | 自动发现 | 显式指定上游 MCP 端点 URL（`bridge` 模式优先读 `MINEAGENT_BRIDGE_*`） |
| `MINEAGENT_BRIDGE_TOKEN` / `MINEAGENT_AIM_TOKEN` | 自动发现 | 显式指定 Bearer Token |
| `MINEAGENT_BRIDGE_CONFIG` / `MINEAGENT_AIM_CONFIG` | 自动发现 | 显式指定 Mod 配置文件路径 |
| `MINEAGENT_BRIDGE_ACTIVE_JSON` / `MINEAGENT_AIM_ACTIVE_JSON` | `~/.mineagent/active.json` / `~/.mcagent/active.json` | 显式指定 Bridge/AIM 发现文件路径 |
| `MINEAGENT_BRIDGE_TIMEOUT_MS` / `MINEAGENT_AIM_TIMEOUT_MS` | `10000` | 上游单次请求超时毫秒数（`/reload` 使用独立超时：Advisor `120000ms`、Bridge 服务端 `110000ms`） |
| `MINEAGENT_INSTANCE_PATH` | 自动发现 | 显式覆盖实例目录（用于辅助提取 `level.dat` 指纹与日志检查） |

---

## Bridge 构建与可选适配器（地图 / 存储）

`bridge-mod` 使用纯 JDK 21 `javac` 针对本地 NeoForge 启动器依赖与实例 `mods/` 构建：

~~~powershell
# 完整编译（含 JourneyMap API v2、MapFrontiers 与 AE2 / RS2 软依赖适配器）
pwsh -File .\bridge-mod\build.ps1 -Libraries "<MC_ROOT>\libraries" -ModLibs "<INSTANCE>\mods"

# 若构建机未安装对应可选 Mod，可按需跳过
pwsh -File .\bridge-mod\build.ps1 -Libraries "<MC_ROOT>\libraries" -ModLibs "<INSTANCE>\mods" -SkipMissingMapMods -SkipMissingStorageMods

# 需要安装到测试实例时追加 -InstallTo "<INSTANCE>"
~~~

- **JourneyMap API v2**：构建脚本自动解压内嵌 `META-INF/jarjar/journeymap-api-*.jar`，用于回显 `PolygonOverlay` 与非持久客户端 `Waypoint`，清理时仅清除 `modId="mineagent"` 图层。
- **MapFrontiers**：只读导入 `VERTEX` 类型 `FrontierDataView`（UUID、维度、名称、颜色、顶点），不修改 MapFrontiers 原有数据。
- **AE2 / RS2**：存在 `appliedenergistics2-*.jar` 或 `refinedstorage-*.jar` 时自动编译对应适配器；传入 `-SkipMissingStorageMods` 可跳过缺失的 AE2 适配器。
- **类加载隔离**：可选适配器仅在对应 Mod 加载时通过反射按需启用，避免缺 Mod 实例出现类加载错误。
