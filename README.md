# MineAgent

让 Codex、Claude Code 或 OpenCode 通过 MCP 读取正在运行的 **Minecraft Java 私人单机世界**。按整合包实际生效的配方算缺料、查 AE2 网络，或让 ME 样板输出器在你确认后制作样板。

**v0.6** 核心流程已在 ATM10 Sky v2.5.0（364 个 Mod）的存档副本中复测。游戏环境为 Minecraft 1.21.1、NeoForge 21.1.265、AE2 19.2.17。

[安装与接入](#clients) · [能力矩阵](#capabilities) · [验证范围](#verification) · [Advisor 工具与参数](advisor/README.md)

<a id="features"></a>

## 可以这样问

| 功能 | 试着问助手 | MineAgent 会做什么 |
| --- | --- | --- |
| 配方查询 | 这个包的万能压印模板有哪些做法？ | 查找包含 KubeJS 修改在内的生效配方，标出需要去 JEI 核对的缺失信息。 |
| 递归算料 | 做 8 个漏斗，算上背包和仓储区还差多少铁？ | 逐层展开配方，优先考虑原版、基础材料和较短路线。按批次扣除可见库存，标出不确定项，也可指定配方。 |
| 基地巡检 | 我在哪？机房里有哪些设备？ | 查看位置和装备，按存档维护分区与路标，扫描已加载区域。 |
| AE2 网络 | 主网里哪个合成任务卡住了？ | 查看主网和子网的库存、供电、频道、合成任务与相关样板供应器。 |
| ME 样板输出 | 先预览发射器缺哪些样板。 | 列出缺口和候选路线，等你选定并确认后消耗空白样板。缺料或输出满时暂停，补齐或腾出空间后继续。 |
| 任务与记忆 | AE2 这章还差哪些前置任务？ | 读取 FTB Quests 队伍进度。启用[存档记忆](skills/mineagent/references/memory.md)后，助手还能按世界记录基地进度与下次目标。 |

编码好的样板需要放进合适的供应器，ME 网络才能使用。v0.6 可巡检合成任务，直接向 ME 下单仍在规划中。

<a id="clients"></a>

## 安装与接入

AI 助手通过 MCP 启动本机的 **Advisor**，由它负责算料和查询。要读取游戏，再安装 **Bridge**，它是运行在 NeoForge 里的 Mod。

### 1. 构建 Advisor

准备 Node.js 20+ 和 [项目指定的 pnpm](advisor/package.json)。在仓库根目录打开 PowerShell 7，执行以下命令。

~~~powershell
pnpm --dir advisor install
pnpm --dir advisor run build
~~~

只想试用示例数据时，直接跳到第 3 步，使用默认的 `mock` 模式。

### 2. 连接游戏

在 Windows 上准备 JDK 21+，将下面两个路径换成启动器的依赖目录和整合包的 Mod 目录。构建需要 FTB Quests、FTB Library、FTB Teams 和 JEI。缺少地图或存储 Mod 时，参照 [Advisor 构建说明](advisor/README.md)选择跳过参数。

~~~powershell
pwsh -File .\bridge-mod\build.ps1 -Libraries "<MC_ROOT>\libraries" -ModLibs "<INSTANCE>\mods"
~~~

将 `bridge-mod/build/` 中生成的 `mineagent-bridge-*.jar` 放进该实例的 `mods/`，启动游戏并进入私人单机存档。对局域网开放后，世界工具会停用。

### 3. 配置助手并检查连接

按客户端示例配置 stdio MCP 服务，使用 `node` 启动 `advisor/dist/src/mcp-server.js`（填写绝对路径）。接入游戏时，在服务的环境变量中设置 `MINEAGENT_DATA_SOURCE=bridge`。重启助手后，问它「调用 `pack_get_profile`，告诉我当前世界和可用能力」。

[Codex](skills/mineagent/examples/codex.md) · [Claude Code](skills/mineagent/examples/claude-code.md) · [OpenCode](skills/mineagent/examples/opencode.md) · [MineAgent 技能](skills/mineagent/SKILL.md)

<a id="capabilities"></a>

## 能力矩阵

| 能力 | mock 离线示例 | aim 旧版连接 | bridge 游戏连接 |
| --- | --- | --- | --- |
| 玩家状态、配方、随身库存 | 支持 | 支持 | 支持 |
| 任务路线 | 依场景 | 需 FTB Quests | 需 FTB Quests |
| 装备、方块、附近与分区扫描 | 支持 | — | 支持 |
| 网络巡检与样板缺口 | 依场景 | — | 需 AE2 |
| ME 样板输出器 | — | — | 需 AE2 和输出器 |
| 方块高亮、JEI 收藏、地图联动 | 开启 UI 工具 | — | 收藏和地图需对应 Mod |
| 单机指令 | 显式启用模拟 | — | 可关闭指令工具 |

指令工具启用时，白名单内的 `/reload` 可直接执行，`/give` 等需单次确认。各工具开关、可选适配器与完整能力标识见 [Advisor 说明](advisor/README.md)。

<a id="verification"></a>

## v0.6 验证范围

- **离线测试**　Advisor 回归测试通过 175/175。
- **实机复测**　覆盖默认算料路线、多路线样板预览、确认出料、缺空白样板或输出满后的续做、区块卸载与重进恢复、重复确认防重扣，以及 `/reload` 或更换输出器后旧预览失效。
- **待实机补测**　界面停止按钮、管道与 ME 输入总线、模拟插取、压印器实际加工、64K 长链、200+ 物品多页网络、无 AE2 启动及部分早期场景。

[Linear 实机记录](https://linear.app/lymane/document/v06-verification-e4ab9fcb9db8) · [早期验证清单](https://linear.app/lymane/document/m7-m9-v04-verification-b1325b00235c) · [v0.6 开发计划](https://linear.app/lymane/document/mineagent-v06-%E5%BC%80%E5%8F%91%E8%AE%A1%E5%88%92-me-%E6%A0%B7%E6%9D%BF%E8%BE%93%E5%87%BA%E5%99%A8-ad70efdc9095)
