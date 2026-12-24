# MineAgent M4 验证与选型记录

> **日期**：2026-12-23  
> **依据计划**：[v0.3-v0.4开发计划.md](../v0.3-v0.4开发计划.md) 第 3 节 M4（M4.1–M4.5）  
> **当前工作站环境说明**：已定位本机 ATM10SKY 实例（`E:\minecraft\异界生活幻想v1.33\.minecraft\versions\All the Mods 10：To the Sky   ATM10SKY`）与 JDK `21.0.7`（`%APPDATA%\.minecraft\runtime\java-runtime-delta`），已完成 Mod 扫描、JAR 构建安装与 API 反编译核验；游戏客户端尚未启动，故实机运行时观测仍严格标注为**待补录**。按测试决策，本轮仅验收自研 `mineagent-bridge`，不再补测旧 AIM 实机路径。

---

## 1. 状态总览

| 子任务 | 工程与自动化状态 | 游戏机实机状态 | 产物 / 证据 |
| --- | --- | --- | --- |
| **M4.1 跑通自研 Bridge** | **已完成（代码 + 防误连单测 + 校验脚本）** | **待补录**（构建 JAR、加载实例、测切档/退出/LAN/重载/暂停） | [aim-mcp-data-source.ts](../advisor/src/aim-mcp-data-source.ts)、[mcp-server.ts](../advisor/src/mcp-server.ts)、[ReadOnlyTools.java](../bridge-mod/src/main/java/dev/mineagent/bridge/ReadOnlyTools.java)、[build.ps1](../bridge-mod/build.ps1)、[verify-m4-bridge.mjs](../advisor/scripts/verify-m4-bridge.mjs) |
| **M4.2 修正库存范围** | **已完成并通过全量单测与 MCP 集成测试** | **待随 M4.1 实机脚本复核** | [contracts.ts](../advisor/src/contracts.ts)、[inventory-scope.ts](../advisor/src/inventory-scope.ts)、[advisor-service.ts](../advisor/src/advisor-service.ts)、[mock-data-source.ts](../advisor/src/mock-data-source.ts)、[m4-regression.test.ts](../advisor/test/m4-regression.test.ts) |
| **M4.3 验证现成高亮** | **已完成公开 API 审计与选型结论** | **待补录**（在游戏机运行 `inspect-instance-mods.ps1` 核对精确版本） | 见第 4 节 + [inspect-instance-mods.ps1](../bridge-mod/scripts/inspect-instance-mods.ps1) |
| **M4.4 验证地图** | **已完成公开 API 审计与选型结论** | **待补录**（核对实例 Mod 版本及四边形读入/回显实测） | 见第 5 节 + [inspect-instance-mods.ps1](../bridge-mod/scripts/inspect-instance-mods.ps1) |
| **M4.5 固定回归样本** | **已完成脱敏样本与夹具规格 + 单测覆盖** | **待补录**（在游戏机创建存档 A / 同名存档 B 与对照截图） | `advisor/test/fixtures/m4/`（11 个文件）、[m4-regression.test.ts](../advisor/test/m4-regression.test.ts) |

---

## 2. M4.1 三路径隔离与防误连

### 2.1 三条路径对照表

| 维度 | `mock`（模拟路径） | `aim`（旧 AIM 路径） | `bridge`（自研 Bridge 路径） |
| --- | --- | --- | --- |
| `MINEAGENT_DATA_SOURCE` | 缺省 / `""` / `mock` | `aim` | `bridge`（兼容别名 `native_bridge`） |
| `DataEnvelope.source` | `"mock"` | `"aim_mcp"` | `"native_bridge"` |
| 默认发现文件 | 无 | 仅 `~/.mcagent/active.json` | 仅 `~/.mineagent/active.json` |
| 配置文件缺省端口 | 无 | `38121` | `38122` |
| 专用环境变量 | `MINEAGENT_MOCK_SCENARIO` | `MINEAGENT_AIM_*` | `MINEAGENT_BRIDGE_*`（未设置时回退 `MINEAGENT_AIM_*`） |
| UI 工具默认开关 | `false` | `true`（按上游工具列表发现） | `true`（按上游工具列表发现） |
| 防误连校验 | 不适用 | 握手或状态出现自研标识时拒绝 | 握手名、状态名或状态 ID 至少一项明确指向自研 Bridge，出现冲突即拒绝 |

> 说明：直接 `new AimMcpDataSource(opts)` 且未传 `bridgeMode` 时默认为 `"auto"`（保留既有 `~/.mineagent/active.json` → `~/.mcagent/active.json` 回退行为与旧构造兼容性）。`mcp-server.ts` 启动入口显式传入 `"bridge"` 或 `"aim"`，严禁跨端点回退误连。

### 2.2 Bridge 侧同步加固

- [ReadOnlyTools.java](../bridge-mod/src/main/java/dev/mineagent/bridge/ReadOnlyTools.java)：`mc_status` 的 `bridge` 对象补充 `"id": "mineagent"` 与 `"name": "mineagent-bridge"`，供 Advisor 在握手后做二次身份校验。
- [build.ps1](../bridge-mod/build.ps1)：`Find-Jdk21` 增加从 `PATH` 中查找 `javac.exe`（JDK 21+）的回退候选，兼容 `JAVA_HOME` 仍指向 JDK 17 但系统已装 JDK 21/25 的开发机（`javac --release 21`）。

### 2.3 待游戏机实机补录清单

在拥有 ATM10SKY 实例的机器上依次执行：

```powershell
# 1. 构建并可选安装 JAR 到实例 mods/
pwsh bridge-mod/build.ps1 -InstallTo "<INSTANCE_PATH>"

# 2. 扫描实例 Mod 版本
pwsh bridge-mod/scripts/inspect-instance-mods.ps1 -InstancePath "<INSTANCE_PATH>"

# 3. 启动自研 Bridge，进入单机存档，准星对准熔炉。按 F3 查看目标方块坐标。
cd advisor
npm run build
node scripts/verify-m4-bridge.mjs --mode bridge --dump-dir ./m4-dump

# 4. 只在旧 AIM 已运行且进入存档后单独执行
node scripts/verify-m4-bridge.mjs --mode aim --dump-dir ./m4-dump
```

| 实机操作 | 预期观测 | 实测结果 |
| --- | --- | --- |
| 启动并进入存档 A（Bridge 模式） | /health 返回 ok 和 mineagent-bridge，source=native_bridge。对照 [CHECK] 与 F3 的目标方块 ID 和坐标。退出码 2 表示准星未命中有效目标，重新瞄准后再运行；1 表示检查失败；0 表示自动检查通过，坐标仍需人工比对 | 待补录 |
| 暂停菜单（`PauseScreen`） | `gamePaused: true`；记录暂停期间 `mc_status`、`mc_inventory`、`mc_recipe`、`mc_quests` 哪些可正常返回 | 待补录 |
| 开放局域网（Open to LAN） | 立即返回 `NOT_SINGLEPLAYER`（由 Bridge 实时 `openToLan` 字段触发，不依赖日志滑窗） | 待补录 |
| 存档内 `/reload` | `OnDatapackSyncEvent` 广播触发 `dataRevision` 递增，旧版本请求返回 `SESSION_EXPIRED` | 待补录 |
| 切档（A → 同名 B） | 旧 `sessionId` 失效，`worldId` 不同 | 待补录 |
| 退出至标题菜单 | `~/.mineagent/active.json` 被移除，查询返回 `BRIDGE_OFFLINE` | 待补录 |

---

## 3. M4.2 库存范围校验与能力分发

### 3.1 统一范围枚举

在 [contracts.ts](../advisor/src/contracts.ts) 定义 `KNOWN_INVENTORY_SCOPES`：

- `player_inventory`
- `nearby`
- `regions`
- `base_chests`
- `containers`
- `ae2_network`
- `rs_network`
- `backpacks`

在 [inventory-scope.ts](../advisor/src/inventory-scope.ts) 提供共用校验函数 `normalizeInventoryScope(raw, fieldName)`，`storageGetInventory` 与 `bomCalculate` 共用同一份校验逻辑（即使 `useVisibleInventory: false`，`bomCalculate` 仍会校验非法 `inventoryScope`）。

### 3.2 行为矩阵

| 数据源 | 缺省 | `player_inventory` | `base_chests` | `nearby` / `regions` / `containers` / `ae2_network` / `rs_network` / `backpacks` | `""` / `"   "` / `"unknown_scope"` / `"PLAYER_INVENTORY"` |
| --- | --- | --- | --- | --- | --- |
| **旧 AIM (`aim_mcp`)** | 查背包，返回 `scope: "player_inventory"` | 查背包，返回 `scope: "player_inventory"` | `CAPABILITY_UNAVAILABLE` | `CAPABILITY_UNAVAILABLE` | `INVALID_ARGUMENT` |
| **自研 Bridge (`native_bridge`，M4 基线)** | 查背包，返回 `scope: "player_inventory"` | 查背包，返回 `scope: "player_inventory"` | `CAPABILITY_UNAVAILABLE` | `CAPABILITY_UNAVAILABLE` | `INVALID_ARGUMENT` |
| **Mock `default`** | 返回 `player_inventory` | 返回 `player_inventory` | `CAPABILITY_UNAVAILABLE` | `CAPABILITY_UNAVAILABLE` | `INVALID_ARGUMENT` |
| **Mock `same-name-alt`** | 返回 `base_chests` | `CAPABILITY_UNAVAILABLE` | 返回 `base_chests` | `CAPABILITY_UNAVAILABLE` | `INVALID_ARGUMENT` |

> 上游缺少 `mc_inventory` 时，`pack_get_profile` 不再宣称 `storage.snapshot` 能力，请求 `player_inventory` 返回 `CAPABILITY_UNAVAILABLE`。同理缺少 `mc_recipe` 时不宣称 `recipes.query`。

---

## 4. M4.3 高亮方案调研与决策

### 4.1 公开接口调研结论

| 候选方案 | 目标功能覆盖 | 公开第三方 API 评估 | 依赖与风险 |
| --- | --- | --- | --- |
| **FindMe**（`Buuz135/FindMe`） | 按物品快捷键（默认 `Y`）在客户端发包搜索附近容器并播放粒子 / 高亮槽位 | 仅面向玩家快捷键触发的按物品搜索（`findme:position_request`），**未提供**“传入任意坐标集合、双箱两半、自定义 TTL 超时、主动清除、切维度自动清除”的公开第三方 API | 无法由 Bridge 精确驱动指定坐标高亮与清除 |
| **Control+F / Searchables 等搜索 Mod** | 界面内文本/关键词过滤或按物品搜箱 | 仅 UI/快捷键搜索层 | 不提供世界空间坐标线框控制 API |
| **MineAgent Bridge 客户端限时轮廓（自研）** | 传入维度 + 坐标列表（双箱两半）+ 默认 15 秒 TTL + 手动清除 + 切维度/切档/目标消失自动清除 | 由 M6 `ui_highlight` 直接驱动客户端渲染线程（NeoForge 1.21.1 `RenderLevelStageEvent` + `LevelRenderer.renderLineBox`） | **零额外 Mod 依赖**，完全可控 |

**决策结论**：依据计划书准则（“只有快捷键搜索时，采用 Bridge 客户端限时轮廓”），**M6 采用 MineAgent Bridge 客户端限时轮廓渲染**，不耦合 FindMe 或其他快捷键搜索 Mod。

### 4.2 实例实测版本号与反编译核验

2026-12-23 在 ATM10SKY 实例运行 `bridge-mod/scripts/inspect-instance-mods.ps1` 与 `javap` 实测结果：

| 类别 | 目标 Mod | 状态 | 实测 JAR 文件名 |
| --- | --- | --- | --- |
| Highlight | `findme` | 已安装 | `findme-3.3.5-neoforge.jar` |
| Highlight | `searchables` | 已安装 | `Searchables-neoforge-1.21.1-1.0.2.jar` |
| Highlight | `controlf` / `whereisit` / `chesttracker` / `inventoryprofiles` | 未安装 | — |

- **`findme-3.3.5-neoforge.jar` 反编译实证**：仅包含 `PositionRequestMessage`、`PositionResponseMessage(List<BlockPos>)`、`ParticlePosition` 粒子提示，未提供指定坐标自定义 TTL、主动清除或切维度自动清除接口，确认采用 MineAgent Bridge 客户端限时轮廓渲染。

---

## 5. M4.4 地图方案调研与决策

### 5.1 公开接口调研结论

| 候选方案 | 公开 API / 坐标模型 | 区域读入（玩家圈选） | 区域回显与路标 | 依赖与限制 |
| --- | --- | --- | --- | --- |
| **JourneyMap API v2.0**（`TeamJM/journeymap-api`, `info.journeymap:journeymap-api-neoforge:2.0.0-1.21.1`） | `@JourneyMapPlugin(targetedApiVersion = "2.0.0")` + `IClientPlugin` / `IClientAPI`（包名 `journeymap.api.v2.*`） | 无内置自由多边形圈选编辑器 | 原生支持 `PolygonOverlay`（按 `modId` 分组显示、更新、清除）与 `Waypoint` / `WaypointGroup` | ATM10SKY 默认内置；采用软依赖隔离类加载，卸载 JourneyMap 后 Bridge 仍可启动 |
| **MapFrontiers**（`alejandrocoria/MapFrontiers`） | JourneyMap 插件 Mod，提供 Java 公开 API（客户端/服务端插件可创建、更新、观察 Frontier） | **支持**玩家在地图上圈选多边形（顶点、维度、稳定 UUID） | 自身渲染 Frontier 图层 | 磁盘**不使用可读 JSON**（内部二进制/NBT + `mapfrontiers:packet_*` 同步）；ATM10SKY 默认通常未预装，需通过 Java API 软依赖读取 |
| **无地图坐标基线（M7.5）** | 两角点 / X,Z 多边形顶点 + `minY` / `maxY` | 手动坐标输入 | 借用 M6 世界高亮标出角点/路标 | 零外部依赖，始终可用 |

### 5.2 M7 实施路线选择

1. **基线必选**：M7.5 两角点 / 文字坐标录入与校验（无地图依赖始终可用）。
2. **第一优先级地图后端**：**JourneyMap API v2 软依赖适配器**——用于回显 `regions.json` 中的多边形区域、名称与 `Y` 范围标签以及临时/命名路标；删除时仅清理 `modId=mineagent` 创建的图层与路标。
3. **第二优先级可选导入后端**：**MapFrontiers Java API 软依赖适配器**——仅当检测到实例已安装 `mapfrontiers` 时启用只读导入，读取玩家圈选的顶点、维度、稳定 ID 并拷贝到 `regions.json`（不改写 MapFrontiers 原数据）。

### 5.3 实例实测与四边形读入/回显验证

- **2026-12-23 实例扫描与 `javap` 核验结果**：
  - `journeymap`：已安装 `journeymap-neoforge-1.21.1-6.0.11.jar`（已由 Modrinth SHA512 校验安装；`META-INF/jarjar/` 内置 `journeymap-api-neoforge-2.0.0-1.21.1.jar` 与 `common-networking-neoforge-1.0.21-1.21.1.jar`）。API 确认提供 `@JourneyMapPlugin` / `IClientPlugin` / `IClientAPI`、`PolygonOverlay`（`MapPolygon` / `MapPolygonWithHoles` + `ShapeProperties`）、`MarkerOverlay`、`Waypoint` / `WaypointGroup` 及 `removeAll(modId, ...)`。
  - `mapfrontiers`：已安装 `MapFrontiers-1.21.1-neoforge-3.0.0-beta.15.jar`（已由 Modrinth SHA512 校验安装；依赖 `neoforge [2,)`、`minecraft [1.21.1, 1.22)`、`journeymap [1.21.1-6.0.11,)`）。API 确认提供 `MapFrontiersAPI.registerClientPlugin(...)`、`IMapFrontiersClientAPI`、`ClientFrontierService`、`FrontierDataView`（`FrontierId(UUID)`、`DimensionId`、`name1`/`name2`、颜色、`FrontierShape.vertices()` 返回 `List<Point2i>`）及增改删事件，内部落盘为 NBT（`NbtFileHelper` / `NbtReadHelper`）。
  - `ftb-chunks`：已安装 `ftb-chunks-neoforge-2101.1.22.jar`（整合包自带）。`FTBChunksClientAPI` 仅提供 `WaypointManager` 与 `MapIconEvent` 单点图标，不支持自由多边形圈选或区域轮廓绘制。
  - `xaero`：未安装。
- 在测试存档用四边形完成一次 **读入 → 持久化到 `regions.json` → JourneyMap 回显与清理** 实测截图与 ID 记录：待补录（游戏未启动）。

---

## 6. M4.5 回归样本与本地测试结果

### 6.1 脱敏回归样本清单（`advisor/test/fixtures/m4/`）

| 文件 | 用途 |
| --- | --- |
| `bridge-status-normal.json` | 自研 Bridge `0.2.0` 正常 `mc_status`（含 `openToLan`、`dataRevision`、`lookingAt`、`bridge.id`/`name`） |
| `bridge-status-paused.json` | 自研 Bridge 暂停状态（`client.screen: "PauseScreen"`） |
| `aim-legacy-status.json` | 旧 AIM `0.5.0-rc.3` 响应（`lookingAt: null`，无直报 `openToLan`/`dataRevision`） |
| `knowledge-full.json` | MC `1.21.1` / NeoForge `21.1.265` 模组列表样本 |
| `tools-list-bridge.json` | 自研 Bridge 6 工具列表 |
| `tools-list-legacy-aim.json` | 旧 AIM 5 工具列表（无 `mc_jei_bookmark`） |
| `tools-list-missing-tools.json` | 仅含 `mc_status`、`mc_knowledge`（用于缺失工具回归） |
| `inventory-save-a.txt` | 存档 A 玩家随身 5 个铁锭样本 |
| `inventory-empty.txt` | 空背包样本 |
| `recipe-empty.txt` | 空配方查询结果样本 |
| `save-a-b-spec.json` | 对齐计划第 7 节固定夹具的存档 A / 同名存档 B 坐标、容器、物品与期望总数规格 |

### 6.2 自动化测试结果

- **已验证命令**：`cd advisor && npm test`（Node.js `v24.14.1`）
- **基线与新增覆盖**：保留原有 5 个测试套件 53 项测试，并新增 [m4-regression.test.ts](../advisor/test/m4-regression.test.ts)（覆盖 M4.1 三路径隔离与防误连、M4.2 全量库存范围校验与能力分发、M4.5 缺失工具/空结果/超时/暂停/存档 A&B 隔离）。
- **本轮复核** 8 个套件、68 项测试全部通过，0 失败、0 跳过。新增 3 项覆盖身份缺失与冲突、自动识别来源、工具发现失败后同一会话重试。空配方返回的 `(none)` 仍按空结果处理。
- **验证脚本模拟检查** 使用模拟端点验证正常命中、准星落空、健康检查身份错误及导出字段。JSON 仅保留版本、能力、目标方块类型、物品 ID 与数量等检查摘要。玩家名、UUID、存档路径和会话标识均排除在导出之外。
- **脚本校验**：`bridge-mod/build.ps1` 与 `bridge-mod/scripts/inspect-instance-mods.ps1` 均通过 PowerShell AST 语法解析；`advisor/scripts/verify-m4-bridge.mjs` 通过 `node --check`。
- **待游戏机补录**：按 `save-a-b-spec.json` 在 ATM10SKY 实际创建存档 A 与同名存档 B，留存游戏坐标截图与 `verify-m4-bridge.mjs --dump-dir` 输出。
