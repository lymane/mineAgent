<h1 align="center">MineAgent</h1>

<p align="center">
  <strong>让 AI 助手读懂你的 Minecraft 整合包和单机存档。</strong><br>
  查魔改配方 · 算材料缺口 · 追踪任务 · 记住基地进度
</p>

<p align="center">
  <img alt="Minecraft Java 1.21.1" src="https://img.shields.io/badge/Minecraft_Java-1.21.1-538234">
  <img alt="NeoForge 21.1.265" src="https://img.shields.io/badge/NeoForge-21.1.265-d46624">
  <img alt="MCP" src="https://img.shields.io/badge/Protocol-MCP-374151">
  <img alt="v0.3 开发中" src="https://img.shields.io/badge/v0.3-in_development-2563eb">
</p>

<p align="center">
  <a href="#features">功能</a> ·
  <a href="#preview">v0.3 预览</a> ·
  <a href="#clients">接入 AI 助手</a> ·
  <a href="docs/m3-verification.md">实机记录</a> ·
  <a href="v0.3-v0.4开发计划.md">路线图</a>
</p>

MineAgent 通过 MCP 把正在运行的 Minecraft 世界接入 Codex、Claude Code 和 OpenCode。你在熟悉的聊天窗口里提问，AI 根据当前整合包生效的配方、背包里的物品和任务书进度回答。

<a id="features"></a>

## 核心功能

| 功能 | 可以直接这样问 |
| --- | --- |
| **配方查询** · 读取整合包和 KubeJS 修改后的配方 | 这个包里的万能压印模板有几种做法？ |
| **递归算料** · 展开中间材料，扣除已有库存，按批次计算余量 | 我要做 10 块铁板，背包里的铁锭还差多少？ |
| **玩家状态** · 查看维度、坐标、主手和随身物品 | 我在哪个维度？身上还剩多少火把？ |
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

## v0.3 预览

> **附近哪里有铁锭？帮我标出最近的箱子。**

- **附近搜索**　默认扫描水平 ±16 格、垂直 ±8 格内已加载的容器。双箱只算一次，机器槽和随身物品分开显示。
- **方块高亮**　用浅蓝色线框标出目标，双箱两半同时显示。默认持续 15 秒，可自定义颜色、时长或提前清除。
- **准星点查**　对准熔炉、漏斗或其他机器，查看原料、燃料、输出和设备状态。可读字段取决于机器类型。
- **装备检查**　按槽位查看手中工具和护甲的剩余耐久、附魔与不可破坏属性。

这些功能依赖自研 MineAgent Bridge，已完成模拟数据测试，游戏内渲染和扫描性能待实机验证。后续 v0.4 计划支持地图划区、分楼层管理设备和按区域算料。[查看开发计划](v0.3-v0.4开发计划.md)

<a id="clients"></a>

## 接入 AI 助手

[Codex](skills/mineagent/examples/codex.md) · [Claude Code](skills/mineagent/examples/claude-code.md) · [OpenCode](skills/mineagent/examples/opencode.md) · [可选长期记忆](skills/mineagent/examples/hindsight.md)

**适用环境**　Minecraft Java 版私人单机世界。当前实测组合为 Minecraft 1.21.1、NeoForge 21.1.265 和 ATM10 Sky。退出存档或开放局域网后，世界查询会停用。

**验证进度**　Claude Code 搭配 Agent In Minecraft（AIM）已实机核对玩家状态、随身库存、魔改配方和 FTB Quests 进度。JEI 收藏和 v0.3 预览功能需要自研 Bridge。
