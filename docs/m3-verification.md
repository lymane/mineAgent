# MineAgent v0.2 · M3 阶段实机联调与验收报告

> **验证日期**：2026-12-22  
> **仓库基线**：`e:\Work\mineAgent`（`advisor/src/aim-mcp-data-source.ts`、`advisor/dist/src/mcp-server.js`、`skills/mineagent/`）  
> **验证范围**：`v0.2开发方案.md` 第 7 节 M3 阶段交付与通过条件（真实单机数据源、真实宿主对话、坐标/库存/魔改配方/任务核对、重启/同名/复制/同路径重建/退出/开放局域网）

---

## 1. 实机测试环境

| 项目 | 实测版本 / 路径 |
| --- | --- |
| **整合包** | All the Mods 10: To the Sky（ATM10SKY），360 个 Mod |
| **游戏与加载器** | Minecraft `1.21.1` / NeoForge `21.1.265`（FML `4.0.45`） |
| **实例目录** | `E:\minecraft\异界生活幻想v1.33\.minecraft\versions\All the Mods 10：To the Sky   ATM10SKY` |
| **游戏内桥接 Mod** | Agent In Minecraft（AIM）`v0.5.0-rc.3`（`127.0.0.1:38121/mcp`，MCP 协议 `2025-06-18`，通过 `C:\Users\Half\.mcagent\active.json` 自动发现） |
| **只读安全边界** | MineAgent `AimMcpDataSource` 强制白名单仅允许 `mc_status`、`mc_inventory`、`mc_recipe`、`mc_quests`、`mc_knowledge`（5 项只读上游工具），屏蔽一切写/命令/控制工具 |
| **Advisor 运行时** | Node.js `v20.20.2`，`MINEAGENT_DATA_SOURCE=aim` 启动 `advisor/dist/src/mcp-server.js` |
| **真实宿主** | Claude Code（`--settings` 指向本机 `magpie` 网关 `http://127.0.0.1:3425`，模型 `auto/gpt-6.2-sol`，加载 `skills/mineagent/`） |

---

## 2. 本阶段实现与回归测试

1. **真实只读数据源**：新增 [advisor/src/aim-mcp-data-source.ts](../advisor/src/aim-mcp-data-source.ts)（`AimMcpDataSource`），接入 `advisor/src/mcp-server.ts`（环境变量 `MINEAGENT_DATA_SOURCE=aim`，默认保留 `mock` 确保 M1/M2 零回归）。
2. **同路径重建识别**：在 `WorldIdentity` / `computeWorkspaceId` 增加可选 `saveFingerprint`（从 `level.dat` 读取 64 位 `WorldGenSettings.seed` 并结合 `saves/<world>/datapacks` 目录创建时间秒级指纹），在不破坏同档重启稳定性的前提下识别同路径删除重建。
3. **单机边界与重载检测**：结合 `mc_status` 与实例 `logs/latest.log` 最近一次世界加载后的日志段，实时检测开放局域网（`NOT_SINGLEPLAYER`）与 `/reload`（递增 `dataRevision`）。
4. **按需 BOM 配方补拉 & FTB Quests SNBT 依赖合并**：`AdvisorService.bomCalculate` 对真实数据源执行有界按需 BFS 配方拉取；`AimMcpDataSource.getQuestProgress` 结合 `mc_quests` 实时队伍进度与 `config/ftbquests/quests/chapters/*.snbt` 合并精确 64 位 Java long 字符串 ID 与 `all`/`any` 依赖边。
5. **单元测试回归**：`advisor/` 执行 `npm test`，**5 suites / 51 tests 全部通过（`pass 51`, `fail 0`）**（含原有 45 项 + 新增 `aim-source.test.ts` 6 项）。

---

## 3. 真实宿主端到端核对（Claude Code + ATM10Sky）

- **测试存档**：`新的世界`（`worldId: ws_b47d7966c084`）
- **玩家提问**：核对当前单机存档 `worldId`、实时维度坐标与主手物品、背包库存及未覆盖范围、魔改物品 `kubejs:universal_press` 生效配方、`Welcome` 章节前沿任务。
- **真实工具调用链**：
  `Skill(mineagent)` → `mcp__mineagent__pack_get_profile` → `Read` → `Read` → `mcp__mineagent__world_get_player_context` → `mcp__mineagent__storage_get_inventory` → `mcp__mineagent__recipe_lookup` → `mcp__mineagent__quest_plan_path`
- **核对结果（全部与游戏画面一致）**：
  - **世界与玩家**：`新的世界`（`ws_b47d7966c084`，`dataRevision: 1`，私密单机），维度 `minecraft:overworld`，坐标 `(4115.53, 95, 52.32)`，主手 `exdeorum:wooden_watering_can x1`（木洒水壶），暂停状态准确。
  - **库存与覆盖范围**：准确列出随身 9 类物品（火把 ×6、牛排 ×16、木洒水壶及 6 本手册/工具），并明确标注快照不完整、未覆盖 `containers` / `ae2_network` / `backpacks`。
  - **KubeJS 魔改配方**：`kubejs:universal_press` 返回 3 条生效配方，准确解析 `allthemods:universal_press`（天空钢锭 ×4、黏液球 ×1、AE2 四种压印模板各 ×1，标注 `runtime:RecipeManager (modpack/KubeJS)`）与 `kubejs:inscriber/universal_press/universal_press_duplicate`，并将无法解析输入的 `extendedae:slicing/universal_press` 标记为 `incomplete: true`（`unparsedCount: 1`），明确提醒在 JEI 中核对而非误判为无材料配方。
  - **FTB Quests 任务**：返回队伍 `half#00000000` 实时进度与 `Welcome` 章节已解锁未完成前沿任务 ID `5327101054562844445`（64 位 Java long 字符串完整保真）。
  - **零写入与环境清理**：本次仅查询未写入任何记忆文件；临时沙箱及 Claude Code 临时项目记录已彻底清除。

---

## 4. M3 生命周期与存档身份边界实机矩阵

| 验收场景 | 实机操作 | 关键观测数据 | 结论 |
| --- | --- | --- | --- |
| **基准世界** | 进入 `新的世界` | `worldId: ws_b47d7966c084`<br>`sessionId: c0dad02e-a5f1-4f10-8f39-52f54472ab73`<br>`saveFingerprint: seed=8318546819194120146;birth=1797933594` | **通过** |
| **开放局域网（Open to LAN）** | 在暂停菜单开启局域网世界 | `pack_get_profile` 与 `world_get_player_context` 均立即返回 `isError: true`, `code: "NOT_SINGLEPLAYER"` | **通过** |
| **退出世界** | 保存并退回标题屏幕 | AIM 清理 `active.json`；两项查询均返回 `isError: true`, `code: "BRIDGE_OFFLINE"` | **通过** |
| **重启 / 重进同档** | 重新进入 `新的世界` | 旧 `sessionId` 触发 `SESSION_EXPIRED`；`worldId` 保持 **`ws_b47d7966c084`**（`worldIdStable: true`）；`sessionId` 刷新为 `78918669-3225-40e3-bd5b-7dd36fb29355`；私密单机状态正常恢复 | **通过** |
| **新建独立存档** | 切入新建的 `test世界`（第 1 版） | 上一会话触发 `SESSION_EXPIRED`；`worldId: ws_a63fef15e803`（`seed=2750321700729975324;birth=1797945606`） | **通过** |
| **同路径重建** | 退出删除 `test世界`，立即以相同名称新建 `test世界`（复用同一 `saves\test世界` 路径） | `sameSavePath: true`，但指纹变为 `seed=-8735779657356833168;birth=1797946034`，`worldId` 自动切换为 **`ws_eb436e1e9ad4`**（`worldIdChanged: true`），旧会话 `SESSION_EXPIRED` | **通过** |
| **同名存档** | 保留 `test世界`，再建同名世界（游戏存为 `saves\test世界 (1)`） | 旧会话 `SESSION_EXPIRED`；`worldId: ws_27bd766c0495`（与 `ws_eb436e1e9ad4` 隔离） | **通过** |
| **复制存档** | 复制 `saves\test世界` 为 `saves\test世界_副本` 并进入副本 | 尽管 `seed=-8735779657356833168` 与源档相同，副本仍获得独立 `worldId: ws_9855737a49b4`（与源档 `ws_eb436e1e9ad4` 及前档 `ws_27bd766c0495` 均不同），旧会话 `SESSION_EXPIRED` | **通过** |

---

## 5. 已知局限与后续改进建议

1. **客户端准星目标（`lookingAt`）**：AIM `0.5.0-rc.3` 的 `mc_status` 未暴露客户端准星方块坐标，当前 `AimMcpDataSource` 诚实返回 `lookingAt: null`；如需准星定位，后续可在自有桥接 Mod 或上游扩展中补充。
2. **专属机器配方输入解析**：AIM `mc_recipe` 基于通用 `RecipeManager` 反射，部分 Mod 专属机器（如 `extendedae:slicing/*`）无法列出输入，目前已正确标注 `incomplete: true` 与 `unparsedCount` 提示玩家核对 JEI。
3. **AIM 上游 `allowCommands` 配置**：本次实机测试时用户实例 `config/agentinminecraft.json` 保留 `allowCommands: true`，由 MineAgent 侧白名单强制限制只读；建议日常使用时在游戏配置中将 `allowCommands` 设为 `false` 形成双保险。
4. **M4/后续高价值需求（实战记录）**：
   - **JEI 书签直推**：玩家在宿主打听某个魔改配方后，支持通过轻量客户端伴生 Mod 直接将目标物品/配方加入游戏内当前内存中的 JEI 收藏单（比修改磁盘 `bookmarks.ini` 实时生效且不破坏只读游戏状态原则）。
   - **渐进式库存视野（无实体扳手）**：优先做服务端准星点查 + 附近已加载容器发现（带预算与双箱去重）+ 按存档保存的命名书签（支持前期散箱子 → 抽屉/精妙控制器 → AE2 `IStorageService` 缓存库存），跨来源默认分列不强行求和。

### 待修复的代码缺口与风险（后续改代码跟踪）

- [ ] **日志尾部 256 KB 滑窗风险（`advisor/src/aim-mcp-data-source.ts`）**：`inspectLatestLogTail` 仅读取 `logs/latest.log` 末尾 256 KB 检测 Open-to-LAN 与 `/reload`。在大型整合包长时运行后，关键日志可能被新日志挤出 256 KB 窗口，导致开放局域网漏检或 `reloadCount` 回落；同时文本关键词匹配存在被 Mod 日志误触发的风险。短期需改为增量偏移/会话级状态锁存，长期由伴生 Mod 服务端事件替代。
- [ ] **`saveFingerprint` 备份还原同路径导致 `worldId` 漂移（`advisor/src/aim-mcp-data-source.ts`、`advisor/src/workspace.ts`）**：当前通过 `datapacks/` 的 `birthtimeMs` 识别同路径重建；在 Windows 上若删除存档后将原备份拷回同一路径，目录创建时间会刷新，导致被识别为新世界、旧世界档案脱钩。后续需补充显式世界档案迁移/重绑入口或更稳定的世界标识策略。
- [ ] **补齐 `bom_calculate` 与 `/reload` 实机链路核对**：当前实机报告仅覆盖单测与基础查询，尚未记录真实宿主调用 `bom_calculate` 按需拉取，以及游戏内执行 `/reload` 后 `dataRevision` 递增且旧版本触发 `SESSION_EXPIRED` 的实机观测。
