# MineAgent Advisor (TypeScript 骨架)

纯代码 + Mock 数据验证骨架，所有业务层均只依赖 `GameDataSource` 抽象接口。

## 目录结构

- `src/contracts.ts`：统一数据契约（含顶层 `worldId` / `sessionId` / `dataRevision` 的 `DataEnvelope`）、任务过滤契约与六个核心只读工具白名单（`READ_ONLY_TOOL_NAMES`）
- `src/errors.ts`：统一错误码（`CAPABILITY_UNAVAILABLE`、`SESSION_EXPIRED`、`NOT_SINGLEPLAYER`、`INVALID_ARGUMENT`、`NOT_FOUND` 等）
- `src/bom.ts`：递归 BOM 算料核心（批量取整、余量复用、共享库存、催化剂、概率副产物、循环检测、未知库存、单次 `preferredRecipes` 路线选择与 `recipeSelections` 回退说明）
- `src/workspace.ts`：按 `instancePath + savePath` 哈希隔离的 `worldId` 计算与 `RecipePreferenceStore` 配方偏好配置存储（M1 不暴露独立偏好修改工具）
- `src/mock-data-source.ts`：Mock 数据源（铁板/铁齿轮多路线样例、同档重启与同名异档隔离、多章节任务图、缺任务 Mod、开局域网禁用）
- `src/aim-mcp-data-source.ts`：真实只读 AIM MCP 数据源（自动发现 `~/.mcagent/active.json`、只读工具白名单、同路径重建指纹、开放局域网与 `/reload` 检测、FTB Quests SNBT 依赖合并）
- `src/advisor-service.ts`：参谋服务编排层（仅暴露六个核心游戏工具、绑定 `worldId` / `sessionId` / `dataRevision`、支持 `quest_plan_path` 可选过滤与按需 BOM 配方拉取）
- `src/mcp-server.ts`：基于 `@modelcontextprotocol/sdk` 的 stdio MCP 入口（支持 `MINEAGENT_DATA_SOURCE=mock|aim`，仅暴露六个核心工具与严格参数校验）
- `test/*.test.ts`：使用 `node:test` 的单元测试与 MCP 端到端测试

## 运行

~~~powershell
cd advisor
npm install
npm test
~~~

连接真实 Minecraft 单机世界（已加载 Agent In Minecraft `0.5.0-rc.3`）时，启动 MCP Server 设置环境变量 `MINEAGENT_DATA_SOURCE=aim` 即可自动通过 `~/.mcagent/active.json` 发现并只读接入。
