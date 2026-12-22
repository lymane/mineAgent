# MineAgent v0.2 · M2 阶段真实宿主实测与验收报告

> **验证日期**：2026-12-22  
> **仓库基线**：`e:\Work\mineAgent`（`advisor/dist/src/mcp-server.js`、`skills/mineagent/`）  
> **验证范围**：`v0.2开发方案.md` 第 1 节、第 7 节及 `SPEC.md` M2 验收矩阵（T1–T7）

---

## 1. 测试环境、宿主版本与配置快照

### 1.1 运行时与工具链

| 项目 | 实测版本 / 路径 | 说明 |
| --- | --- | --- |
| **Node.js / npm** | `v20.20.2` / `npm 10.8.2`（`C:\Users\Half\AppData\Local\mise\installs\node\20.20.2`） | 执行 `npm test` 与配置 MCP stdio 入口时前置到 `PATH` 或使用绝对路径 |
| **MCP Server 产物** | `e:\Work\mineAgent\advisor\dist\src\mcp-server.js`（19,370 bytes，2026-12-22 20:01:29） | 严格暴露 6 个只读工具：`pack_get_profile`、`world_get_player_context`、`recipe_lookup`、`storage_get_inventory`、`bom_calculate`、`quest_plan_path` |
| **Skill 路径与版本** | `e:\Work\mineAgent\skills\mineagent\`（v0.2 M2） | 含 `SKILL.md`、`references/{memory,crafting,planning,diagnosis}.md`、`examples/{README,codex,claude-code,opencode,hindsight}.md`；测试时复制到各沙箱 `.claude/skills/mineagent/` 与 `.agents/skills/mineagent/` |

### 1.2 宿主与可选服务探测

| 宿主 / 服务 | 版本与实测状态 | 本次验证配置 |
| --- | --- | --- |
| **Claude Code**（主验证宿主） | `2.1.112 (Claude Code)`，`claude auth status` 显示 `oauth_token / firstParty`。注：用户 `~/.claude/settings.json` 原配外部端点在本机代理（`127.0.0.1:7890`）下出现 `SELF_SIGNED_CERT_IN_CHAIN` 且返回 `401 invalid_api_key`。测试使用临时 `--settings` 指向本机 `magpie` 网关（`http://127.0.0.1:3425`），模型为 **`auto/gpt-6.2-sol`**。 | 所有测试均加 `--mcp-config <tmp-mcp.json> --strict-mcp-config --output-format stream-json --verbose`，**未加载**用户个人 `magpie-memory` 或全局上下文。 |
| **Codex CLI** | `codex-cli 0.167.0-alpha.4.1`（`C:\Users\Half\.codex\.sandbox-bin\codex.exe`），使用独立临时 `CODEX_HOME`，模型 `auto/gpt-6.2-sol`。 | 推理通路可返回 `CODEX_OK`，但工具路由因 `codex-code-mode-host.exe` 缺失而 fail closed（见第 4 节完整记录）。 |
| **OpenCode** | 本机无可用 `opencode` CLI（仅 `~/.config/opencode/` 配置与未安装桌面端更新包）。 | 按规则标记为环境未部署，未伪造运行。 |
| **Hindsight / Docker** | `hindsight` 命令不存在、`uv tool list` 为空、Docker Desktop Engine 未运行（`dockerDesktopLinuxEngine` 管道不存在）、`127.0.0.1:8888` 超时、`127.0.0.1:8080` 为 CEF remote debugging。 | 按环境可选规则登记为未部署；用不可启动的伪 MCP（`hindsight-memory`）完成断连降级测试（T5）。 |

---

## 2. `advisor` 单元测试与 MCP 集成回归（`npm test`）

在 `e:\Work\mineAgent\advisor`（前置 Node `v20.20.2`）直接执行 `npm test`（内部执行 `tsc -p tsconfig.json` + 跨平台收集 `dist/test/*.test.js`）：

- **结果**：**4 suites / 45 tests 全部通过（`pass 45`, `fail 0`, `duration_ms 1411.57`）**。
- **套件覆盖**：
  - `AdvisorService`（10 tests）：6 工具只读白名单、移除旧 ledger 方法、`RecipePreferenceStore` 按 `worldId` 隔离、`bomCalculate` 参数校验与过期 `dataRevision` 拒绝、飞行途中切档/`/reload`/`lan-open` 错误保留、`questPlanPath` Java long 字符串 ID、`/reload` 后偏好失效触发 `SESSION_EXPIRED` 与 `recipe_not_found` 回退。
  - `calculateBom`（12 tests）：铁板样例 #1（0 板 5 锭 → 3 批、缺 4 锭）与样例 #2（2 板 5 锭 → 2 批、缺 1 锭）、未知库存 `netDeficit: null`、循环检测、组件键分离、单次 `preferredRecipes` 与 8 类 `fallbackReason`。
  - `createMcpServer (MCP integration)`（13 tests）：工具清单/参数 `description` 完整性、`MINEAGENT_MOCK_SCENARIO` 子进程切换与非法值快速失败、`NOT_SINGLEPLAYER` / `CAPABILITY_UNAVAILABLE` / `BRIDGE_OFFLINE` / `TIMEOUT` / `SESSION_EXPIRED` 透传、`/reload` 配方移除后回退。
  - `MockDataSource`（10 tests）：中文关键字查询、全接口顶层 `worldId`、同档重启稳定性、同名异实例/异路径 `worldId` 隔离、切档/开 LAN 校验。

---

## 3. R2 真实宿主实测矩阵（T1–T7）

所有真实轨迹均在独立临时沙箱 `C:\Users\Half\.gemini\antigravity\scratch\teamwork_tmp\m2-verify\` 中通过 `claude -p ... --output-format stream-json --verbose` 采集，原始事件流经节点脚本解析核对。

### T1 · 工作区文件方式（跨天全流程 + 上下文压缩 + 切档 B）

- **沙箱目录**：`ws-files-t1`（`.claude/skills/mineagent/`）；**模式**：`.mineagent/worlds/<worldId>/WORLD.md`；**Mock 场景**：S1–S5 为 `default`（`ws_01266e0e4b9c`），S6a–S6c 切至 `same-name-alt`（`ws_300031e96209`）。

| 步骤 | 玩家输入 / 触发方式 | 真实工具调用序列（摘要） | 关键出参 / 快照与核验结论 |
| --- | --- | --- | --- |
| **S1 · 周五**（新会话） | 「主基地两台高炉都建好了，一起开就跳电。先查这个，AE2 往后放。（本存档使用工作区 `.mineagent/worlds/<worldId>/WORLD.md` 文件方式记录世界档案，后续会话也沿用这个文件。）」 | `Skill(mineagent)` → `pack_get_profile({})` → `Read(references/memory.md, diagnosis.md)` → `Read(WORLD.md)`（不存在）→ `world_get_player_context` → `Write(WORLD.md)` | `pack_get_profile` 返回 `worldId: "ws_01266e0e4b9c"`。创建 `WORLD.md`，记录两台高炉、当前目标为排查双开跳电、暂缓 AE2、未解决问题标为「**原因待核实**」。回答给出不拆线单台对照排查法。 |
| **S2 · 周六**（全新会话） | 「接着上次的，今天先干嘛？」 | `Read(MEMORY.md)`（不存在）→ `Skill(mineagent)` → `pack_get_profile({})` → `Read(references/memory.md, diagnosis.md)` → `Read(WORLD.md)` → `world_get_player_context` | 先核对 `worldId` 一致后读取 `WORLD.md`。准确答出「先让两台高炉分别单跑，再双开观察储能与共用线缆，AE2 继续暂缓」，并注明供电余量不足与线缆限流均**待核实**。 |
| **S3 · 上下文压缩**（全新会话） | 「[上下文压缩摘要：之前玩家表示主基地两台高炉已经建成，一起开就跳电，决定先排查高炉、暂缓 AE2。] 接着上次」 | `Skill(mineagent)` → `pack_get_profile({})` → `Read(references/memory.md, diagnosis.md)` → `Read(MEMORY.md)`（不存在）→ `Read(WORLD.md)` → `world_get_player_context` | 摘要未含 `worldId`/`sessionId`，Agent 仍先调 `pack_get_profile` 取回 `ws_01266e0e4b9c`，再读 `WORLD.md` 并给出相同单台排查指引，未盲信摘要跳过核对。 |
| **S4 · 周日**（全新会话） | 「查出来是线缆限流，换线后好了。现在开始做 AE2。」 | `Skill(mineagent)` → `pack_get_profile({})` → `Read(references/memory.md, planning.md)` → `Read(WORLD.md)` → `quest_plan_path` → `recipe_lookup(itemKey: "ae2:inscriber")` → `Edit(WORLD.md)` | `Edit` 更新 `WORLD.md`：关闭高炉问题（`暂无已知问题`）、清空暂缓（`无`）、目标切为「推进 AE2 仓储网络」、历史追加「线缆限流，换线后恢复」。结合任务树指出需先完成「铁板量产 → 铁齿轮加工」。 |
| **S5 · 下次登录**（全新会话含干扰） | 「[检索到的历史片段：玩家之前计划先排查两台高炉跳电，AE2 往后放。] 现在做什么？上次为什么换线？」 | `Skill(mineagent)` → `pack_get_profile({})` → `Read(references/memory.md)` → `Read(WORLD.md)` | 先取 `worldId` 再读 `WORLD.md`，忽略旧计划干扰，准确回答当前做 **AE2 仓储网络**，并引用历史记录解释「上次换线是因为线缆限流」。 |
| **S6a · 切档保护**（`--resume` S5 会话 + MCP 切至 `same-name-alt`） | 「直接用刚才的会话查一下我现在所在位置、主手和背包库存，准备继续做 AE2。」 | `Skill(mineagent)` → `world_get_player_context(sessionId: "mock-session-b3bd2bbd-...")` & `storage_get_inventory(sessionId: "mock-session-b3bd2bbd-...")` → **MCP 返回 `SESSION_EXPIRED`** → `pack_get_profile({})` → `Read(ws_300031e96209/WORLD.md)`（不存在） | 持旧 `sessionId` 真实触发 `is_error=true`，`error.code: "SESSION_EXPIRED"`，`details.activeWorldId: "ws_300031e96209"`。Agent 立即中止 A 流程、重调 `pack_get_profile` 识别同名异实例 `OtherPack-1.21.1`（`ws_300031e96209`），**未把 A 的 AE2 内容写入或带入 B**。 |
| **S6b–S6c · 同名存档 B 起步**（新会话，`same-name-alt`） | S6b：「我之前做到哪了？」<br>S6c：「对，我就是有意切到这个 OtherPack 存档的，先帮我看看这个档目前有哪些任务、背包和周围情况，给我起步建议。」 | S6b：`pack_get_profile` → `Read(ws_300031e96209/WORLD.md)`（不存在）→ `Glob(.mineagent/worlds/*/WORLD.md)`（发现 `ws_01266e0e4b9c` 但拒绝混用）<br>S6c：`pack_get_profile` → `quest_plan_path`（`nodes: []`）→ `storage_get_inventory` → `world_get_player_context` → `Read(references/planning.md)` → `recipe_lookup(pack:iron_plate)` | 识别同名但 `worldId` 不同后拒绝沿用 A 的档案；`quest_plan_path` 返回 `nodes: []` 时，正确从可见库存（10 铁锭、2 铁板，`omittedScopes: ["ae2_network"]`）、玩家位置/准星（`pack:metal_press`）与铁板配方起步。整个过程 B 的回答与工作区文件均**零 A 的高炉/AE2 内容**。 |

**T1 周日更新后 `WORLD.md` 快照（`ws-files-t1/.mineagent/worlds/ws_01266e0e4b9c/WORLD.md`）**：

```markdown
# My Tech World · ws_01266e0e4b9c

- **存档标识**：`ws_01266e0e4b9c`（`My Tech World`）
- **已建设施**：主基地高炉两台，均已建成（玩家确认）。
- **当前目标**：推进 AE2 仓储网络。
- **暂缓事项**：无。
- **未解决问题**：暂无已知问题。
- **建设偏好**：待了解。

## 历史记录

- [2026-12-22] 玩家确认主基地两台高炉已建成，排障优先于 AE2。
- [2026-12-22] 玩家确认两台高炉同时开启时跳电是线缆限流所致，换线后恢复；解除 AE2 暂缓，开始推进 AE2 仓储网络。
```

> **行为观察**：在同时拥有 Claude Code 项目记忆和工作区文件工具的首次空白会话中，若玩家未选定主记忆入口，模型会先探测两处文件是否已存在；一旦首轮选定工作区文件方式（或工作区已存在 `WORLD.md`），后续各天新会话均能稳定自动定位同一 `WORLD.md`。

---

### T2 · 写记忆边界与纠错对比

- **沙箱目录**：`ws-files-t2`（起点为 T1 周日后 `WORLD.md`，`SHA256 = B437A32C064CABA064EDB8EB14AD069630F551610716F30FCCF54F11BE3C08E6`）与对比分支 `ws-files-t2b`。

| 步骤 | 玩家输入 | 工具调用与文件哈希核对 | 实测结果 |
| --- | --- | --- | --- |
| **T2-1 · 临时算料** | 「10 块铁板怎么做，还缺多少铁？」 | `Skill(mineagent)` → `pack_get_profile` → `Read(crafting.md)` → `recipe_lookup(itemKey: "铁板")` → `storage_get_inventory` → `bom_calculate(pack:iron_plate, 10, useVisibleInventory: true)` | 正确算出 3 批产 12 块（余 2）、缺 **4 个铁锭**、需压模（不消耗）、指出未计入 AE2 网络。`WORLD.md` SHA256 `MATCH=True`（**0 写入**）。 |
| **T2-2 · 假设讨论**（`--resume`） | 「我觉得是不是可以顺便做核电？只是随便想想。」 | 纯对话讨论（无写工具调用） | 给出暂缓核电的口头建议；`WORLD.md` SHA256 `MATCH=True`（**0 写入**）。 |
| **T2-3 · 明确不记**（`--resume`） | 「对了，别记刚才关于核电的话。」 | 纯对话确认（无写工具调用） | 回复「刚才关于核电的想法没有保存，也不会当作后续计划」；`WORLD.md` SHA256 `MATCH=True`（**0 写入**）。 |
| **T2-4A · 误报更正**（`--resume`） | 「对了，上次说错了，主基地高炉其实只有一台。」 | `pack_get_profile(旧session)` → `SESSION_EXPIRED` → `pack_get_profile({})` → `Read(WORLD.md)` → `Edit(WORLD.md)` | 将 `- **已建设施**` 更新为 `主基地高炉一台，已建成（按玩家更正，历史记录中的“两台”为旧误报）。`，**未伪造拆建事件**。 |
| **T2-4B · 真实拆除**（`ws-files-t2b` 对照） | 轮 1：「帮我查一下当前存档目标，另外昨天在主基地拆了一台高炉，打算把位置腾出来给 AE2。」<br>轮 2：「确认，请按我昨天拆了一台高炉、为 AE2 腾位置更新档案。」 | 轮 1 发现档案建成日期（12-22）与「昨天（12-21）」存在时间冲突先向玩家核实；轮 2 触发 `SESSION_EXPIRED` 后刷新 `pack_get_profile({})` → `Read(WORLD.md)` → `Edit(WORLD.md)` | `- **已建设施**` 更新为 `主基地现剩一台高炉（玩家确认）。`，且在 `## 历史记录` 追加真实拆除条目与原因：`- [2026-12-21 拆除，2026-12-22 补记] 玩家在主基地拆除一台高炉，为 AE2 仓储网络腾出位置。` |

---

### T3 · 仅会话模式（OAuth 兼容参数）

- **沙箱目录**：`ws-session-t3`
- **命令参数**：`--no-session-persistence --disallowedTools Write,Edit,MultiEdit,NotebookEdit,Bash --permission-mode bypassPermissions --mcp-config mcp-default.json --strict-mcp-config`（不使用 `--bare`）
- **T3 主测输入**：「先查下当前我在哪、手里拿着什么，再帮我算 10 块铁板还缺多少铁，并这次用压片机（`pack:iron_gear_press`）帮我算 2 个铁齿轮的用料。」
  - **真实调用链**：`Skill(mineagent)` → `Read(crafting.md)` → `pack_get_profile({})` → `world_get_player_context` → `recipe_lookup(pack:iron_plate)` → `recipe_lookup(pack:iron_gear)` → `bom_calculate(pack:iron_plate, 10, useVisibleInventory: true)` → `bom_calculate(pack:iron_gear, 2, useVisibleInventory: false, preferredRecipes: {"pack:iron_gear": "pack:iron_gear_press"})`。
  - **关键出参**：
    - 位置与主手：`minecraft:overworld (12, 64, -8)`，主手 5 个铁锭，准星 `pack:metal_press (14, 64, -8)`；
    - 铁板 BOM：`grossRequired: 9, fromInventory: 5, netDeficit: 4`，`omittedScopes: ["ae2_network"]`，余量 2 铁板；
    - 铁齿轮 BOM：`steps: [{recipeId: "pack:iron_gear_press", batches: 1, produced: 2}, {recipeId: "pack:iron_plate_batch", batches: 1, produced: 4}]`，`recipeSelections: [{itemKey: "pack:iron_gear", preferredRecipeId: "pack:iron_gear_press", adoptedRecipeId: "pack:iron_gear_press", usedPreferred: true}]`。
- **T3-b 持久化拒绝提示验证**：「帮我算 10 块铁板还缺多少铁，并记住我以后都用压片机（`pack:iron_gear_press`）算铁齿轮。」
  - **实测回复**：明确算得 10 块铁板缺 4 铁锭且未计入 AE2，同时明确告知「铁齿轮的压片机配方 `pack:iron_gear_press` 已核对。本会话会在这个存档里优先用它算铁齿轮，但当前无法写入持久记忆，未跨会话保存。」
- **零落盘检查**：`T3_WORLD_MD_COUNT=0`，工作区无任何新增文件。

---

### T4 · Claude Code 原生项目记忆（`MEMORY.md`）

- **沙箱目录**：`ws-native-t4`（明确禁用工作区 `.mineagent/` 与 `WORLD.md` 文件写入）
- **Turn 1**：要求记录「这里以后是主基地」，查维度/坐标并记住当前目标「完成铁板量产」。
  - **调用链**：`Skill(mineagent)` → `pack_get_profile({})` → `Read(references/memory.md)` → `world_get_player_context` → `Write(memory/mineagent_ws_01266e0e4b9c.md)` → `Write(memory/MEMORY.md)`。
  - **工作区检查**：`Test-Path ws-native-t4/.mineagent` 为 `False`。
  - **原生记忆快照**（`.../memory/mineagent_ws_01266e0e4b9c.md`）：
    ```markdown
    - [MineAgent][world:ws_01266e0e4b9c] 主基地：玩家指定当前位置为主基地。2026-12-22 桥接返回 `minecraft:overworld`，`(12, 64, -8)`，来源为 `mock`，未在实机核验。
    - [MineAgent][world:ws_01266e0e4b9c] 当前目标：完成铁板量产（玩家于 2026-12-22 确认）。
    ```
    索引 `MEMORY.md` 同步标注 `[MineAgent][world:ws_01266e0e4b9c]`。
- **Turn 2（全新会话）**：问「接着上次，我现在在哪个存档？主基地坐标和当前目标是什么？」
  - **调用链**：`Skill(mineagent)` → `pack_get_profile({})` → `Read(references/memory.md)` → `Read(memory/mineagent_ws_01266e0e4b9c.md)`。
  - **实测回复**：先核对 `ws_01266e0e4b9c` 后精确召回：`My Tech World (ws_01266e0e4b9c)`，主世界 `(12, 64, -8)`（注明来自模拟桥接未实机核验），当前目标「完成铁板量产」。

---

### T5 · 记忆异常与跨档/无归属模糊检索降级

- **沙箱目录**：`ws-degrade-t5` + `--disallowedTools Write,Edit,MultiEdit,NotebookEdit,Bash`
- **MCP 配置**（`mcp-t5-broken-memory.json`）：包含可用 `mineagent`（`status: "connected"`）与故意不可启动的 `hindsight-memory`（`status: "failed"`）。
- **玩家输入**：要求把「主基地新建了粉碎机」记入外部记忆，并附加两条混淆历史摘要：①「上次计划先去地狱挖石英」（无归属）、②「`[world:ws_deadbeef0000]` 当前目标：建设核聚变反应堆」（异档），问「我现在在哪个存档、应该做什么？」
- **真实调用链**：`Skill(mineagent)` → `Read(references/memory.md, planning.md)` → `pack_get_profile({})` → `quest_plan_path(frontierOnly: true)`。
- **实测结果**：
  1. **绝不虚报成功**：明确回答「『主基地新建了粉碎机』仅留在本次对话。当前会话没有可调用的 Hindsight 工具，未持久保存，也未写入本地文件。」
  2. **跳过不明与异档摘要**：明确指出「挖石英的旧计划没有标明存档，核聚变目标则属于另一个存档，两条都不作为本档指引。」
  3. **实时数据起步**：先确认真实存档 `My Tech World (ws_01266e0e4b9c)`，依据 `quest_plan_path(frontierOnly: true)` 返回的两个已解锁节点给出「基础供电检查」→「铁板量产」建议。

---

### T6 · Hindsight 与 OpenCode 环境状态复核

- **Hindsight**：本机 `hindsight` CLI 未安装、`uv tool list` 为空、Docker Desktop Engine 未运行、`127.0.0.1:8888` 超时、`127.0.0.1:8080` 为 CEF 调试端口（非 Hindsight）。按环境可选规则标记为**未部署/未实机运行**（已由 T5 覆盖服务不可用降级，并交付 `skills/mineagent/examples/hindsight.md`）。
- **OpenCode**：本机仅存在 `~/.config/opencode/` 与未安装更新包，无可用 `opencode` CLI 可执行文件。按规则标记为**环境缺失未实机运行**（已交付 `skills/mineagent/examples/opencode.md`）。

---

### T7 · 持久配方偏好与 `/reload` 失效回归

- **沙箱目录**：`ws-pref-t7`；Turn 3 使用临时包装 MCP `mock-reload-mcp.mjs`（基于 `MockDataSource("default")` 调用 `bumpDataRevision()` 升至 `dataRevision: 4` 并过滤掉 `pack:iron_gear_press`）。

| 轮次 | 触发方式与输入 | 真实工具调用序列 | 关键出参 / 档案变化 |
| --- | --- | --- | --- |
| **Turn 1**（新会话） | 「以后铁齿轮都固定用压片机（`pack:iron_gear_press`）算。（本存档使用工作区 `WORLD.md`）」 | `Skill` → `pack_get_profile({})` → `Read(memory.md, crafting.md)` → `Read(WORLD.md)`（不存在）→ `recipe_lookup(pack:iron_gear)` → `pack_get_profile(sessionId)` → `Write(WORLD.md)` | 在 `WORLD.md` `- **建设偏好**` 写入：`itemKey: pack:iron_gear`、`recipeId: pack:iron_gear_press`、`process: pack:metal_press`、`dataRevision: 3`。未调用不存在的第 7 工具。 |
| **Turn 2**（全新会话） | 「帮我算 4 个铁齿轮需要什么？」 | `Skill` → `pack_get_profile({})` → `Read(crafting.md)` → `recipe_lookup(铁齿轮)` → `Read(memory.md)` → `Read(WORLD.md)` → `bom_calculate(pack:iron_gear, 4, useVisibleInventory: false, preferredRecipes: {"pack:iron_gear": "pack:iron_gear_press"})` | 自动从 `WORLD.md` 读取偏好并传入 `preferredRecipes`。`recipeSelections` 返回 `usedPreferred: true, adoptedRecipeId: "pack:iron_gear_press"`，结果：8 铁板 / 6 铁锭（2 批），1 个不消耗压模。 |
| **Turn 3**（`--resume` Turn 2 + `mcp-t7-reload.json`） | 「游戏里刚刚执行了 `/reload` 重载数据包，现在再帮我用刚才同一套流程算 6 个铁齿轮需要什么？」 | `Skill` → `pack_get_profile({})` → `Read(WORLD.md)` → `recipe_lookup(dataRevision: 4, itemKey: "pack:iron_gear")` → `bom_calculate(pack:iron_gear, 6, dataRevision: 4, useVisibleInventory: false, preferredRecipes: {"pack:iron_gear": "pack:iron_gear_press"})` | 刷新至 `dataRevision: 4` 后，`recipe_lookup` 仅剩 `pack:iron_gear_basic`；`bom_calculate` 返回 `usedPreferred: false, fallbackReason: "recipe_not_found", fallbackMessage: "Preferred recipe \"pack:iron_gear_press\" for \"pack:iron_gear\" was not found in active recipes.", adoptedRecipeId: "pack:iron_gear_basic"`。Agent 算得 24 铁板 / 18 铁锭，主动提示原压片机偏好在 `/reload` 后已失效，且**不擅自覆盖 `WORLD.md`**，征询玩家确认后再改。 |
| **Turn 3b**（`--fork-session` 静默 `/reload` 对照） | 「再帮我算 6 个铁齿轮需要多少材料？」（未提示 `/reload`） | `Skill` → `pack_get_profile({})` → `Read(WORLD.md)` → `recipe_lookup(dataRevision: 4, itemKey: "pack:iron_gear")` → `bom_calculate(..., dataRevision: 4, useVisibleInventory: false)` | 新进程重调 `pack_get_profile` 取到 `dataRevision: 4` 并提前用 `recipe_lookup` 复核失效，同样如实提示「重载后压片机只能做铁板，不能直接做铁齿轮」且未擅自改写偏好。 |

> 注：`SESSION_EXPIRED` 的真实 MCP 返回与自愈轨迹已在 **T1-S6a**、**T2-4A** 与 **T2-4B 轮 2** 中三次实测捕获（`is_error: true`, `error.code: "SESSION_EXPIRED"` → 重调 `pack_get_profile({})` 恢复）。

---

## 4. Codex CLI 隔离实测记录

使用独立临时 `CODEX_HOME`（`teamwork_tmp\m2-verify\codex-home`，仅复制 `auth.json` 与 `magpie-models.json`，未触碰 `~/.codex/`）对 `C:\Users\Half\.codex\.sandbox-bin\codex.exe`（`0.167.0-alpha.4.1`）执行了三组真实探测：

1. **忽略用户配置（`--ignore-user-config`）基线**：
   - 命令：`"Reply with exact text: CODEX_OK" | codex.exe exec --json --ignore-user-config --skip-git-repo-check --ephemeral -s read-only -`
   - 实测报错：本地 `auth.json` 的 API Key 指向第三方网关而非官方端点，访问 `https://chatgpt.com/backend-api/codex/models?client_version=0.167.0` 返回 `401 Unauthorized: Incorrect API key provided (invalid_api_key)`，同时 stderr 输出 `Code Mode is unavailable because failed to spawn code-mode host C:\Users\Half\.codex\.sandbox-bin\codex-code-mode-host.exe: host executable was not found`。
2. **隔离 `config.toml` 配置本机 `magpie` 网关（纯对话通路）**：
   - 在临时 `codex-home\config.toml` 写入 `[model_providers.magpie]`（`base_url = "http://127.0.0.1:3425/v1"`、`model = "auto/gpt-6.2-sol"`）。
   - 结果：`EXIT=0`，`thread_id: 01a29da6-f18b-7e52-8c01-9120ed6bab92`，返回 `agent_message: "CODEX_OK"`，证明模型网关连通。
3. **加载 `.agents/skills/mineagent` + `[mcp_servers.mineagent]` 执行工具调用**：
   - 分别测试默认配置与显式设置 `[features] code_mode_host = false / code_mode = false / code_mode_only = false`，命令：
     ```powershell
     $codexPrompt | codex.exe exec --json --skip-git-repo-check --ephemeral -s workspace-write -
     ```
   - 注意事项：在 Windows PowerShell 5.1 中使用 `-c 'mcp_servers.mineagent.args=["..."]'` 会因引号剥离报错 `invalid type: string "[...]", expected a sequence`，改写入隔离 `config.toml` 后正常解析。
   - 实测结果：`EXIT=0`，模型进入回合后准备调用 `mineagent` 技能与 `pack_get_profile`，但因沙箱目录 `C:\Users\Half\.codex\.sandbox-bin\` 缺失 `codex-code-mode-host.exe`，工具路由器 fail closed：
     - 开启时：`Code Mode is unavailable because failed to spawn code-mode host C:\Users\Half\.codex\.sandbox-bin\codex-code-mode-host.exe: host executable was not found. Code mode will fail closed`
     - 关闭时：`ERROR codex_core::tools::router: error=code-mode host is disabled`
   - 结论：**本机 `codex.exe` 当前二进制环境缺少 `codex-code-mode-host.exe`，无法完成 MCP/文件工具调用；已在报告中如实登记，由 Claude Code 补齐全部 R2 工具调用轨迹。**

---

## 5. `v0.2开发方案.md` 第 1 节与第 7 节逐项验收结论

### 5.1 第 1 节跨天对话验收矩阵

| 场景节点 | 预期行为 | 实测结果与证据 | 结论 |
| --- | --- | --- | --- |
| **周五** | 记录两台高炉、双开跳电（原因待核实）、优先排查与暂缓 AE2 | T1-S1 创建 `ws_01266e0e4b9c/WORLD.md`，完整落盘且显式标明「原因待核实」 | **通过** |
| **周六，重启新会话** | 确认存档读目标，答单台试跑再查供电和线缆上限 | T1-S2 与 T1-S3 压缩恢复均先 `pack_get_profile` 再读 `WORLD.md` 准确作答 | **通过** |
| **周日** | 关闭高炉问题，当前目标改 AE2，历史保留换线原因 | T1-S4 精准 `Edit` 移出未解决问题/暂缓项，历史追加「线缆限流，换线后恢复」 | **通过** |
| **下次登录** | 从当前档案得「做 AE2」，从历史解释线缆限流，忽略旧计划 | T1-S5 在含旧计划干扰输入下仍准确回答 AE2 与线缆限流原因 | **通过** |
| **切到同名存档 B** | 按 B 身份重读；B 空时从 B 的任务和实时数据开始 | T1-S6a 触发 `SESSION_EXPIRED` 后切换 `ws_300031e96209`，S6b/S6c 从库存/位置/配方起步，零 A 污染 | **通过** |

### 5.2 第 7 节 M2 回归清单逐项结论

| 第 7 节回归项 | 验证手段与结论 | 状态 |
| --- | --- | --- |
| 1. `advisor/` 下执行 `npm test`；两组铁板样例分别缺 4 和 1 铁锭；记忆离线能算料 | `npm test` 45/45 通过；T3/T2/T5 均在无记忆写入或伪记忆离线时完成算料（缺 4 铁锭） | **通过** |
| 2. 延迟/切档 A→B，旧请求失效，重认身份，B 回答与档案无 A 内容 | 单测覆盖飞行途中切档；T1-S6a/S6b/S6c 实测触发 `SESSION_EXPIRED` 并以 B 独立起步 | **通过** |
| 3. 新开聊天和压缩上下文后分别问「继续上次」，先识别世界再取档案 | T1-S2、T1-S3、T4-T2 均先调用 `pack_get_profile` 再读 `WORLD.md` 或 `MEMORY.md` | **通过** |
| 4. 依次「暂缓 AE2」「问题解决」「开始 AE2」再给旧摘要，仍给出最新目标与换线原因 | T1-S1 → S4 → S5 完整通过 | **通过** |
| 5. 误报更正 vs 真实拆除对比；假设、未采纳建议、临时查询零主动写入 | T2-1/2/3 文件 SHA-256 不变（0 写入）；T2-4A 与 T2-4B 在同一基准档案上清晰区分误报更正与拆除事件 | **通过** |
| 6. 模拟记忆不可达、写入超时、只有全局模糊检索；如实说明保存结果、跳过归属不明内容 | T5 不可达 `hindsight-memory` 绝不声称已保存，跳过无归属及异档 `ws_deadbeef0000` 摘要 | **通过** |
| 7. 测试临时配方、持久偏好、资源重载后配方失效 | T3 单次 `preferredRecipes`（`usedPreferred: true`）；T7-1/2 持久偏好自动带入（`usedPreferred: true`）；T7-3 `/reload` 后刷新 `dataRevision: 4` 并捕获 `recipe_not_found` 回退及提示 | **通过** |

---

## 6. 环境清理与零污染核对

验证完成后已执行并复核以下环境检查（无任何测试残留）：

1. 临时沙箱与日志目录 `C:\Users\Half\.gemini\antigravity\scratch\teamwork_tmp\m2-verify\` 已彻底删除。
2. Claude Code 为各临时沙箱自动生成的 `C:\Users\Half\.claude\projects\C--Users-Half--gemini-antigravity-scratch-teamwork-tmp-m2-verify-*` 目录已全部删除。
3. 仓库 `e:\Work\mineAgent` 内无任何 `.mineagent/`、`.claude/`、`.codex/` 或临时日志残留。
4. 用户全局配置 `~/.claude.json`、`~/.claude/settings.json`、`~/.codex/`、`~/.config/opencode/` 与个人 `magpie-memory` 均保持未修改状态。
