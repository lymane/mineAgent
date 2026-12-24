<h1 align="center">MineAgent</h1>

<p align="center">
  <strong>让 AI 助手读懂你的 Minecraft 整合包和单机存档。</strong><br>
  查魔改配方 · 算材料缺口 · 追踪任务 · 记住基地进度
</p>

<p align="center">
  <img alt="Minecraft Java 1.21.1" src="https://img.shields.io/badge/Minecraft_Java-1.21.1-538234">
  <img alt="NeoForge 21.1.265" src="https://img.shields.io/badge/NeoForge-21.1.265-d46624">
  <img alt="MCP" src="https://img.shields.io/badge/Protocol-MCP-374151">
  <img alt="v0.4 开发完成待实机" src="https://img.shields.io/badge/v0.4-dev_complete_%7C_live_pending-d97706">
</p>

<p align="center">
  <a href="#features">功能</a> ·
  <a href="#preview">v0.3–v0.4 功能</a> ·
  <a href="#capabilities">能力矩阵</a> ·
  <a href="#clients">接入 AI 助手</a> ·
  <a href="docs/m7-m9-v0.4-verification.md">v0.4 验收清单</a> ·
  <a href="v0.3-v0.4开发计划.md">路线图</a>
</p>

MineAgent 通过 MCP 把正在运行的 Minecraft 世界接入 Codex、Claude Code 和 OpenCode。你在熟悉的聊天窗口里提问，AI 根据当前整合包生效的配方、背包里的物品和任务书进度回答。

<a id="features"></a>

## 核心功能

| 功能 | 可以直接这样问 |
| --- | --- |
| **配方查询** · 读取整合包和 KubeJS 修改后的配方 | 这个包里的万能压印模板有几种做法？ |
| **递归算料** · 展开中间材料，扣除已有库存，按批次计算余量；支持按基地分区与不确定性分级 | 我要做 8 个漏斗，背包加仓储区的铁锭还差多少？ |
| **玩家状态** · 查看维度、坐标、主手、装备耐久与随身物品 | 我在哪个维度？身上装备耐久还够吗？ |
| **基地分区** · 划分三维长方体/多边形楼层与命名路标，按存档隔离，可选地图联动 | 把 Y 56–65 划为仓储区、66–75 划为机房，机房有哪些机器？ |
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

另一条 ExtendedAE 切片机配方只返回了产物。MineAgent 会标明缺少的输入信息，提示你在 JEI 中核对。[查看实测记录](docs/m3-verification.md)

<a id="preview"></a>

## v0.3–v0.4 功能一览

> **v0.3**：附近哪里有铁锭？帮我标出最近的箱子。  
> **v0.4**：把地图圈选的范围分成两层：Y 56–65 是仓储区，66–75 是机房；用背包和仓储区的铁锭算一下，做 8 个漏斗还差多少铁？

- **附近搜索与区域设备巡检（`storage_get_inventory` / `region_inspect`）**　支持默认半径（±16 XZ / ±8 Y）与多区域联合扫描（分片预算、不强制加载区块）。双箱和重叠区域先合并物理来源再统计；区分「位置相邻」与「已验证连通」，机器槽与疑似代理控制器单独分列。
- **三维分区与地图可选联动（`region_list` / `region_edit` / `ui_map_overlay`）**　支持两角点长方体和 X-Z 多边形加 `minY`/`maxY`（负坐标向下取整），按 `worldId` 与 `saveFingerprint` 隔离保存 `regions.json` 并带 `expectedRevision` 并发校验；可选接入 **JourneyMap API v2**（区域/路标回显，仅清理 `modId=mineagent` 图层）与 **MapFrontiers**（只读导入多边形），无地图 Mod 时坐标输入与 `ui_highlight` 角点/路标高亮仍完整可用。
- **区域库存接入递归算料（`bom_calculate`）**　共用统一库存选择与去重流程，支持 `inventoryScope="regions"`、`regionIds` 与显式 `includePlayer: true`；完整覆盖返回精确缺口，部分覆盖给出已见试算与缺失范围，完全不可读保持 `inventory=null` / `netDeficit=null`，未解析配方指明具体中间件与配方 ID。
- **方块高亮、准星点查与装备检查（`ui_highlight` / `world_inspect_block` / `world_get_player_context`）**　浅蓝色线框默认 15 秒（双箱标两半，支持目标失效检测）；准星或坐标点查返回原料、燃料、输出、朝向与跳过的受限容器原因；结构化读取主副手与护甲耐久/附魔。

<a id="capabilities"></a>

## 能力矩阵与接入

| 能力标识 | 说明 | `mock` | 旧 AIM (`aim`) | Bridge v0.4 (`bridge`) |
| --- | --- | :---: | :---: | :---: |
| `player.state` / `recipes.query` / `storage.snapshot` | 基础玩家状态、配方与随身库存 | ✅ | ✅ | ✅ |
| `quests.progress` | FTB Quests 进度与依赖 | 视场景 | 装 Mod 时 | 装 Mod 时 |
| `player.equipment` / `world.inspect_block` | 结构化装备槽与单方块点查 | ✅ | ❌ | ✅ |
| `storage.nearby` / `storage.regions` / `world.inspect_area` | 附近搜索、多区域库存与设备清单 | ✅ | ❌ | ✅ |
| `ui.jei_bookmark` / `ui.highlight` | JEI 收藏与世界空间方块线框（需启用 UI 工具） | 需显式启用 | ❌（JEI 仅 Bridge） | ✅ |
| `ui.map_overlay` / `ui.map_import` | JourneyMap v2 回显 / MapFrontiers 只读导入 | ✅（开启 UI 时） | ❌ | 装对应地图 Mod 且就绪时 |

> 详细构建参数（含 `-SkipMissingMapMods` 软依赖编译）与环境变量（如 `MINEAGENT_WORKSPACE_DIR`、`MINEAGENT_ENABLE_UI_TOOLS`）见 [advisor/README.md](advisor/README.md)。

<a id="clients"></a>

## 接入 AI 助手

[Codex](skills/mineagent/examples/codex.md) · [Claude Code](skills/mineagent/examples/claude-code.md) · [OpenCode](skills/mineagent/examples/opencode.md) · [可选长期记忆](skills/mineagent/examples/hindsight.md)

**适用环境**　Minecraft Java 版私人单机世界。当前目标组合为 Minecraft 1.21.1、NeoForge 21.1.265 和 ATM10 Sky。退出存档或开放局域网后，世界查询会停用。

**验证进度**　
- **已实机核对（v0.2 + AIM）**：玩家状态、随身库存、魔改配方与 FTB Quests 进度（见 [M3 实测记录](docs/m3-verification.md)）。
- **已完成代码与本地验证（v0.3 M5–M6 & v0.4 M7–M9）**：Advisor TypeScript 编译及单元/Mock/Bridge 夹具测试、Bridge JDK 21 离线编译与地图类隔离加载已验证；游戏内渲染、JourneyMap/MapFrontiers 联动、扫描性能与实机闭环待在 ATM10SKY 客户端补录（详见 [v0.3 验收记录](docs/m6-v0.3-verification.md) 与 [v0.4 验收与实机待补清单](docs/m7-m9-v0.4-verification.md)）。
