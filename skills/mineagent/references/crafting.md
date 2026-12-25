# 配方查询、库存覆盖与 BOM 算料参考

## 1. 配方查询（`recipe_lookup`）

- **参数**：`sessionId`、`dataRevision`、`itemKey`（支持精确 `itemId` 或本地化名称，如「铁板」）、`cursor`、`limit`（正整数 1..200，默认 20）。
- **版本与分页绑定**：连续分页拉取 `nextCursor` 时，保持同一 `sessionId` 与 `dataRevision`；若游戏内执行 `/reload`（`world_run_command` 的 `/reload` 会触发异步数据包同步，在后续 Tick 推进 `dataRevision`）或切档导致 `SESSION_EXPIRED`，先重调 `pack_get_profile` 刷新后再查。
- **可信度与覆盖检查**：
  - 核对返回的 `coverage`（`standard_only` | `partial_modded` | `full_snapshot`）与 `unparsedCount`。
  - 留意每条 `RecipeRecord` 的 `source`、`sourceNotes`（例如 KubeJS 魔改覆盖说明）以及 `incomplete?: boolean`。若 `incomplete: true` 或 `unparsedCount > 0`，明确提示存在未完全解析配方，需要玩家游戏内核对。

## 2. 库存快照（`storage_get_inventory`）与覆盖范围

- **参数**：可选 `scope`（`player_inventory`、`nearby`、`regions`、`base_chests` 等）、`sessionId`、`itemId`、`componentsKey`、`cursor`、`page`、`limit`（1..100，默认 20）、`includePlayer`；`scope="nearby"` 额外支持 `radiusXZ`（1..32，默认 16）、`radiusY`（1..16，默认 8）；`scope="regions"` 必传非空 `regionIds`（由 `region_list` 取得且必须同维度）。
- **默认范围与 `includePlayer` 显式选入**：
  - 缺省或 `scope="player_inventory"` 仅查随身快捷栏+主背包（`includePlayer` 不可为 `false`）。
  - `scope="nearby"` 或 `"regions"` 时，`includePlayer` 默认 `false`（不包含随身物品）；仅当玩家明确要求（如「背包加仓储区」）时传 `includePlayer: true`，随身物品会单独列在 `nearby.playerItems` / `regions.playerItems`，算料时仅合并一次。
- **附近/区域容器去重、跨界与分列（v0.3–v0.4）**：
  - `items` 仅汇总 `category: "storage"` 的仓储容器；多区域或跨批查询先合并物理来源再汇总物品，重叠区域与双箱按规范 ID 仅计一次。
  - **双箱跨界**：任一半落入所选区域即计整箱并标 `crossesBoundary: true`，返回两半坐标；若另一半区块未加载或不可读，标 `unverified: true` 与 `unverifiedReason` 并计入 `coverage.unverifiedSources`（严禁强制加载区块）。
  - `playerItems`（随身）、`machineSources`（机器槽位）、`proxySources`（疑似控制器代理）与穿戴装备均默认排除出仓储汇总，并在 `omittedScopes` 与 `omittedScopeReasons` 中说明排除原因。
  - 若 `sources` 含 `hasUnverifiedDistinctViews: true`，明确说明多面视图关系未核实、仅计入主视图。
  - 若 `coverage.unloadedChunks > 0`，明确说明未加载方向（`unloadedDirections`）；若存在 `skippedSources` 或 `unverifiedSourceDetails`，说明跳过/未核实原因。
  - 区域查询同时返回 `samplingWindow`（`startedAt` / `completedAt`）与 `regionsRevision`；编辑区域或切维度会使旧扫描游标失效。
- **目标定位（`ui_highlight`）**：
  - 玩家说「标出来 / 高亮最近的箱子」时，调用 `ui_highlight({ action: "highlight", dimension, positions, expectedBlockId, durationSeconds: 15, seeThrough: true })`；双箱须同时传入 `positions` 中的两半坐标，已知方块 ID 时传入 `expectedBlockId` 防止目标已拆除/替换/未加载仍返回成功。
  - `seeThrough` 默认为 `true`：在保留前景线框清晰度的同时可隔墙透视显示（传 `false` 可恢复按方块深度遮挡渲染）；仍沿用原有 TTL 到期、切维度、登出/停服、开放局域网及逐方块卸载/拆除/替换自动清理机制。玩家说「取消高亮」时调用 `action: "clear"`。
  - 若 `ui_highlight` 返回 `CAPABILITY_UNAVAILABLE`（如旧 AIM 或未启用 UI 工具），退回文本播报坐标、方向与距离。
- **可见范围声明**：每次引用库存或净缺口结论时，必须核对返回中的 `complete`、`omittedScopes` 与 `omittedScopeReasons`（例如 `["ae2_network"]`、`["unloaded_chunks"]`、`["machine_slots"]`、`["proxy_controllers"]`、`["worn_equipment"]`）。
  - 当 `complete: false` 或 `omittedScopes` 非空时，明确说明未覆盖容器或已排除范围，净缺口仅基于当前可见 `scope` 计算。
- **临时性约束**：库存快照仅作本轮计算，不主动写入持久记忆。

## 3. BOM 算料（`bom_calculate`）与不确定性表达

- **核心入参**：`targetItemId`、`quantity`（必填）；可选 `targetComponentsKey`、`sessionId`、`dataRevision`、`useVisibleInventory`（默认 `true`）、`inventoryScope`、`regionIds`（`inventoryScope="regions"` 时必填）、`includePlayer`、`preferredRecipes`、`stopAtItems`、`maxSteps`（默认 200）。
- **共用库存选择与单一库存池**：`bom_calculate` 与 `storage_get_inventory` 共用同一来源选择与去重流程；只读取一次库存供所有递归分支共享扣减，不重复累加。
- **默认配方排序与防绕路规则**：未在 `preferredRecipes` 显式指定路线时，`bom_calculate` 优先选择标准合成与常规烧炼，**主动避开解压拆解路线**（如 `exdeorum:compressed_*`、`allthecompressed:*`、`*_from_compressed*`，除非对应压缩原料已有正可用库存）与**矿机/产矿/筛网等生成型绕路**（如 `occultism:miner*`、`exdeorum:*sieve*`、`productivebees:*`、`mysticalagriculture:*` 等，默认直接收敛为 `raw_material`）。若玩家确实需要按压缩解压或矿机路线算料，必须通过 `preferredRecipes` 显式指定对应 `recipeId`。
- **理论算料模式**：当库存完全未知或玩家只问理论总用料时，传入 `useVisibleInventory: false`。此时返回 `inventory: null`、`bom.inventoryKnown: false`，所有材料 `fromInventory: 0`、`netDeficit: null`，仍完整输出 `steps` 与 `grossRequired`。
- **结果字段解读（`data.bom`）**：
  - `steps`：每个合成步骤的 `recipeId`、`process`、`outputKey`、`batches`（按产出量向上取整）、`produced` 与 `source`。
  - `surplus`：批次向上取整或副产物产生的余量；同一轮算料内会在后续步骤优先复用，共享可见库存也只扣减一次，不重复计入。
  - `catalysts`：配方中标注 `catalyst: true` 的催化剂，必须持有但不消耗。
  - `byproducts`：概率副产物（`chance < 1`），给出期望数量 `expectedAmount`、`chance` 与来源 `fromRecipeId`。
  - `materials`：叶子需求明细，包含 `grossRequired`、`fromInventory`、`netDeficit` 及 `reason`（`raw_material` | `cycle_external` | `unparsed_recipe` | `automated_stop` | `budget_limit`）。
  - `pendingConfirmation`：需人工确认的阻断或歧义项，常见前缀为 `tag:<tagOrKey>`（多候选 Tag，引擎优先选择有库存的候选否则取首项，须提示玩家确认）、`unparsed:<recipeId>`、`invalid_output:<recipeId>`、`cycle:<itemKey>`、`budget_exceeded:<itemKey>`（同时 `truncated: true`）。
- **覆盖状态与不确定性表达（M9.3：`inventoryCoverage` & `uncertainty`）**：

| `uncertainty.mode` | 触发条件 | 回答必须包含的内容 |
| --- | --- | --- |
| `exact` | `inventoryCoverage.status === "complete"` 且全部展开配方可解析（`isProvisional: false`） | 明确告知在所选范围内的精确材料缺口，并列出 `omittedScopeReasons` 说明已排除项（如机器槽/代理控制器）。 |
| `provisional_partial` | 存在未加载区块、跳过容器、未核实双箱或截断，但仍有部分可见来源（或 `includePlayer: true` 读到随身库存） | 给出**已见数量**、按已见库存试算的**暂定缺口**，以及 `inventoryCoverage.missingScopeSummary` 中缺失范围（如某木桶未核实/某方向区块未加载）。 |
| `unknown_inventory` | `useVisibleInventory: false` 或目标范围完全不可读（无可用来源且随身未计入），此时 `inventory: null`、`netDeficit: null` | 严格保持库存与净缺口未知（不把未读当 `0`），给出总毛需求 `grossRequired` 与不可读原因，提示玩家补全或加载区块后重算。 |
| `unresolved_recipes` | `bom.pendingConfirmation` 存在 `unparsed:*` / `invalid_output:*` / `cycle:*` | 从 `uncertainty.unresolvedRecipes` 指出具体中间件 `itemKey`、配方 `recipeId`、`reason` 与 `verificationSteps`（例如用 `recipe_lookup` / JEI 核对或 `preferredRecipes` 指定）；需要时可用 `ui_jei_bookmark` 收藏待核对条目。 |

> 若同时存在「部分库存覆盖」与「未解析配方」，须同时报告 `missingScopeSummary` 与 `unresolvedRecipes`，不得只报其中一项。

## 4. `makeItemKey` 规则与固定配方

### `makeItemKey` 键格式

`preferredRecipes`、`stopAtItems` 以及返回中的 `recipeSelections` / `surplus` 均以 `makeItemKey(itemId, componentsKey)` 区分物品与数据组件：

- 无 `componentsKey`（未设或为空）→ `itemId`（例如 `pack:iron_gear`）
- 有 `componentsKey` → `${itemId}#${componentsKey}`（例如 `pack:custom_plate#comp_v2`）

### 单次指定路线（「这次用压片机算」）

1. 先调用 `recipe_lookup` 确认目标工艺对应的精确 `recipeId`（例如 `pack:iron_gear_press`）。
2. 调用 `bom_calculate` 时传入 `preferredRecipes: { "<makeItemKey>": "<recipeId>" }`，并绑定当前 `sessionId` 与 `dataRevision`。
3. 返回后必须核对 `bom.recipeSelections` 中的 `usedPreferred`、`adoptedRecipeId`、`adoptedProcess`、`fallbackReason` 与 `fallbackMessage`：

| `fallbackReason` | 含义与提示方式 |
| --- | --- |
| `recipe_not_found` | 当前生效配方中找不到指定 `recipeId`（可能受 `/reload` 或魔改移除影响），已采用回退配方。 |
| `output_mismatch` | 指定配方无法保证正产出该 `itemKey`，已回退并提示核对产物与组件键。 |
| `incomplete_recipe` | 指定配方结构未完全解析（`incomplete: true`），提示玩家游戏内核对。 |
| `cycle_conflict` | 选用该配方会触发合成循环冲突，已避开或挂起确认。 |
| `satisfied_by_inventory` | 已有可见库存或本轮余量已满足需求，无需执行该步合成。 |
| `automated_stop` | 该物品命中 `stopAtItems`（已自动化截断），未继续展开。 |
| `budget_limit` | 展开步数达到 `maxSteps` 上限，未继续使用该偏好。 |
| `not_needed` | 本次算料展开未经过该物品。 |

### 跨会话持久偏好（「以后都用压片机」）与重载失效

- **6 工具当前阶段（无第 7 写入工具）**：
  1. 在支持持久化的主记忆入口（例如 `WORLD.md` 的 `- **建设偏好**`）记录 `itemKey`、`recipeId`、`process` 与绑定的 `dataRevision`。
  2. 后续新会话每次调用 `bom_calculate` 前，从当前世界档案读取 `- **建设偏好**` 并自动组装进 `preferredRecipes`。
  3. 在仅当前会话模式下无法跨会话保存，须直接告知玩家该偏好仅本轮有效。
- **可选第 7 工具阶段**：若宿主暴露了 `recipe_preference`（`set / remove / list`），优先使用该工具持久化并校验 `sessionId` 与 `dataRevision`。
- **资源重载失效处理**：当收到 `SESSION_EXPIRED`（`dataRevision` 变更）或 `recipeSelections` 返回 `recipe_not_found` / `output_mismatch` / `incomplete_recipe` 时：
  1. 立即调用 `pack_get_profile` 刷新 `dataRevision`；
  2. 调用 `recipe_lookup` 核验原偏好 `recipeId` 是否仍存在且产出匹配；
  3. 如实向玩家说明原偏好失效原因及当前采用的回退配方，征得确认后更新或移除档案中的 `- **建设偏好**`。
