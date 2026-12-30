<h1 align="center">MineAgent</h1>

<p align="center">
  <strong>让 AI 助手读懂你的 Minecraft 整合包和单机存档。</strong><br>
  查魔改配方 · 算材料缺口 · 巡检 AE2 网络 · 输出样板 · 追踪任务
</p>

<p align="center">
  <img alt="Minecraft Java 1.21.1" src="https://img.shields.io/badge/Minecraft_Java-1.21.1-538234">
  <img alt="NeoForge 21.1.265" src="https://img.shields.io/badge/NeoForge-21.1.265-d46624">
  <img alt="MCP" src="https://img.shields.io/badge/Protocol-MCP-374151">
  <img alt="v0.6 ATM10 Sky verified" src="https://img.shields.io/badge/v0.6-core_flows_verified-2ea043">
</p>

<p align="center">
  <a href="#features">功能</a> ·
  <a href="#preview">v0.3–v0.6 功能</a> ·
  <a href="#capabilities">能力矩阵</a> ·
  <a href="#clients">接入 AI 助手</a> ·
  v0.6 实机记录见 Linear 文档 `v0.6-verification`（用 Linear MCP 的 `list_documents` 搜索，再用 `get_document` 读取） ·
  <a href="v0.6开发计划.md">路线图</a>
</p>

MineAgent 通过 MCP 把正在运行的 Minecraft 世界接入 Codex、Claude Code 和 OpenCode。你在熟悉的聊天窗口里提问，AI 根据当前整合包生效的配方、背包/仓储/AE2 网络库存和任务书进度回答。

<a id="features"></a>

## 核心功能

| 功能 | 可以直接这样问 |
| --- | --- |
| **配方查询** · 读取整合包和 KubeJS 修改后的配方 | 这个包里的万能压印模板有几种做法？ |
| **递归算料** · 多级展开与原版/最短链启发式，扣除已有库存；支持按基地分区与不确定性分级 | 我要做 8 个漏斗，背包加仓储区的铁锭还差多少？ |
| **玩家状态** · 查看维度、坐标、主手、装备耐久与随身物品 | 我在哪个维度？身上装备耐久还够吗？ |
| **基地分区** · 划分三维长方体/多边形楼层与命名路标，按存档隔离，可选地图联动 | 把 Y 56–65 划为仓储区、66–75 划为机房，机房有哪些机器？ |
| **AE2 存储网络** · 发现主/子网、读取库存、分析样板缺口与合成卡单 | 主 ME 里还有哪些网络？64K 组件还缺哪些样板？ |
| **ME 样板输出器** · 预览缺口样板与多路线选择，经确认后批量出料并支持断点恢复 | 用主 ME 网预览发射器缺的样板，确认后再做。 |
| **单机安全指令** · 仅限私人单机两级门控执行（Tier 1 白名单直执，Tier 2 需单次确认令牌） | 帮我执行 `/reload` 刷新配方。 |
| **FTB Quests** · 查询队伍进度和任务依赖 | AE2 这章还有哪些前置任务没完成？ |
| **JEI 收藏** · 通过 MineAgent Bridge 添加或移除物品与配方 | 把刚才那条配方加到 JEI 收藏栏。 |
| **存档记忆** · 启用记忆后，分别记录每个世界的目标和问题 | 上次高炉跳电是怎么解决的？接下来要做什么？ |

### 配方查询示例 · ATM10 Sky

在 All the Mods 10: To the Sky 实测中，MineAgent 找到了万能压印模板的 3 条生效配方。下面是其中一条的材料清单。

~~~text
万能压印模板    kubejs:universal_press
配方 ID         allthemods:universal_press

  4 × 天空钢锭
  1 × 黏液球
  4 × AE2 压印模板（四种各 1 个）
~~~

另一条 ExtendedAE 切片机配方只返回了产物。MineAgent 会标明缺少的输入信息，提示你在 JEI 中核对。实测记录见 Linear 文档 `m3-verification`（用 Linear MCP 的 `list_documents` 搜索，再用 `get_document` 读取）。

<a id="preview"></a>

## v0.3–v0.6 功能一览

> **v0.3–v0.4**：划出仓储区和机房，用背包和仓储区的库存算缺口，标出目标容器。
>
> **v0.5**：列出主/子 ME 网络、分析样板缺口、定位卡住的合成任务与供应器。
>
> **v0.6**：新增 `mineagent:pattern_outputter` 游戏内样板输出器（先预览、确认后出料），优化多级 BOM 默认配方启发式并支持单机两级指令执行。

- **附近搜索、区域巡检与三维分区（`storage_get_inventory` / `region_list` / `region_edit` / `region_inspect`）**　支持默认半径与多区域联合扫描（分片预算、不强制加载区块），双箱与重叠区域先合并物理来源再统计；三维区域按 `worldId` 与 `saveFingerprint` 隔离保存，可选接入 **JourneyMap API v2** 与 **MapFrontiers**（无地图 Mod 时可回退 `ui_highlight`）。
- **多级 BOM 启发式算料（`bom_calculate`）**　统一默认配方分层与展开链代价评分，避免误入压缩材料拆解、装饰模组逆转换、生成/刷怪模拟模组与采矿机绕路；保留显式 `preferredRecipes` 最高优先级与合理拆包行为。
- **AE2 网络发现、样板缺口与合成诊断（`storage_network_list` / `storage_network_patterns` / `storage_network_jobs`）**　读取主/子网供电、频道与存储概况，支持按世界隔离的网络别名；`analyze_gaps` 复用 BOM 排序，区分合成/处理样板与多路线候选项。
- **ME 样板输出器（`pattern_outputter`）**　`list` / `preview` / `confirm` / `stop` / `status` 全链路；多路线时返回 `routeSelectionRequired` 与 `routeChoices`，选定 `selectedRecipeIds` 后保留无歧义中间配方；支持缺空白样板（`no_blanks`）与出口占满（`output_full`）自动暂停续跑、卸载区块与退出重进恢复、幂等重试（`duplicate: true`），以及 `/reload` 与拆机换新机后的旧预览失效保护。
- **单机两级指令（`world_run_command`）**　严格限定私人单机（非单机/局域网立即拒绝）；无条件黑名单拦截危险指令；Tier 1（如 `/reload`、`/seed`、`/locate`）直执且 `/reload` 使用独立服务端 `110s` / Advisor `120s` 超时；Tier 2（如 `/give`、`/setblock`、`/tp`）强制单次 `confirmationToken` 确认。

<a id="capabilities"></a>

## 能力矩阵与接入

| 能力标识 | 说明 | `mock` | 旧 AIM (`aim`) | Bridge v0.6 (`bridge`) |
| --- | --- | :---: | :---: | :---: |
| `player.state` / `recipes.query` / `storage.snapshot` | 基础玩家状态、配方与随身库存 | ✅ | ✅ | ✅ |
| `quests.progress` | FTB Quests 进度与依赖 | 视场景 | 装 Mod 时 | 装 Mod 时 |
| `player.equipment` / `world.inspect_block` | 结构化装备槽与单方块点查 | ✅ | ❌ | ✅ |
| `storage.nearby` / `storage.regions` / `world.inspect_area` | 附近搜索、多区域库存与设备清单 | ✅ | ❌ | ✅ |
| `storage.ae2` / `storage.patterns` / `storage.crafting_jobs` | AE2 网络、样板缺口与合成任务巡检 | 视场景 | ❌ | 装 AE2 时 |
| `storage.pattern_outputter` | ME 样板输出器预览、确认、暂停与恢复 | ❌ | ❌ | 装 AE2 时（仅私密单机） |
| `storage.rs` | RS2 存储网络（预留契约） | ❌ | ❌ | 装 RS2 时 |
| `world.run_command` | 单机两级安全指令执行（需启用命令工具） | 需显式启用 | ❌ | ✅（仅私密单机） |
| `ui.jei_bookmark` / `ui.highlight` | JEI 收藏与世界空间方块线框（需启用 UI 工具） | 需显式启用 | ❌（JEI 仅 Bridge） | ✅ |
| `ui.map_overlay` / `ui.map_import` | JourneyMap v2 回显 / MapFrontiers 只读导入 | ✅（开启 UI 时） | ❌ | 装对应地图 Mod 且就绪时 |

> 详细构建参数（含 `-SkipMissingMapMods` / `-SkipMissingStorageMods`）与环境变量见 [advisor/README.md](advisor/README.md)。

<a id="clients"></a>

## 接入 AI 助手

[Codex](skills/mineagent/examples/codex.md) · [Claude Code](skills/mineagent/examples/claude-code.md) · [OpenCode](skills/mineagent/examples/opencode.md) · [可选长期记忆](skills/mineagent/examples/hindsight.md)

**适用环境**　Minecraft Java 版私人单机世界。当前目标组合为 Minecraft 1.21.1、NeoForge 21.1.265、ATM10 Sky（v2.5.0）和 AE2 19.2.17。退出存档或开放局域网后，世界查询与写入工具会停用。

**验证进度**　
- **已实机核对（v0.2 + AIM）**：玩家状态、随身库存、魔改配方与 FTB Quests 进度（见 Linear 文档 `m3-verification`，用 Linear MCP 的 `list_documents` 搜索，再用 `get_document` 读取）。
- **已完成离线测试与核心实机复测（v0.3–v0.6）**：Advisor 编译与回归测试 **175/175 通过**；Bridge JDK 21 编译 `46` 源文件（完整加载 JourneyMap API 与 AE2 `19.2.17`）。在 ATM10 Sky 临时副本存档已通过 `LYM-2`（`#38` / `#46` / `#47` / `/reload`）与 `LYM-3`（`no_blanks` 与 `output_full` 暂停续跑、卸载区块与退出重进恢复、防重扣/出料与幂等重试、`/reload` 与换新机旧预览失效），详见 Linear 文档 `v0.6-verification`（用 Linear MCP 的 `list_documents` 搜索，再用 `get_document` 读取）。
- **待补测边界项**：GUI 交互/停止按钮、管道与 ME 输入总线及模拟插取、压印器实加工、64K 长链、200+ 物品多页 ME 网络、无 AE2 实例启动，以及 v0.4 尾项（见 Linear 文档 `m7-m9-v0.4-verification` 与 `v0.6-verification`，用 Linear MCP 的 `list_documents` 搜索，再用 `get_document` 读取）。
