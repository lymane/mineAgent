# MineAgent Advisor (TypeScript 骨架)

纯代码 + Mock 数据验证骨架，所有业务层均只依赖 `GameDataSource` 抽象接口。

## 目录结构

- `src/contracts.ts`：统一数据契约（含顶层 `worldId` / `sessionId` / `dataRevision` 的 `DataEnvelope`）、任务过滤契约与六个核心只读工具白名单（`READ_ONLY_TOOL_NAMES`）
- `src/errors.ts`：统一错误码（`CAPABILITY_UNAVAILABLE`、`SESSION_EXPIRED`、`NOT_SINGLEPLAYER`、`INVALID_ARGUMENT`、`NOT_FOUND` 等）
- `src/bom.ts`：递归 BOM 算料核心（批量取整、余量复用、共享库存、催化剂、概率副产物、循环检测、未知库存、单次 `preferredRecipes` 路线选择与 `recipeSelections` 回退说明）
- `src/workspace.ts`：按 `instancePath + savePath` 哈希隔离的 `worldId` 计算与 `RecipePreferenceStore` 配方偏好配置存储（M1 不暴露独立偏好修改工具）
- `src/mock-data-source.ts`：Mock 数据源（铁板/铁齿轮多路线样例、同档重启与同名异档隔离、多章节任务图、缺任务 Mod、开局域网禁用）
- `src/advisor-service.ts`：参谋服务编排层（仅暴露六个核心游戏工具、绑定 `worldId` / `sessionId` / `dataRevision`、支持 `quest_plan_path` 可选过滤）
- `src/mcp-server.ts`：基于 `@modelcontextprotocol/sdk` 的 stdio MCP 入口（仅暴露六个核心工具与严格参数校验）
- `test/*.test.ts`：使用 `node:test` 的单元测试与 MCP 端到端测试

## 运行

~~~powershell
cd advisor
npm install
npm test
~~~

后续接入真实 AIM 时，只需新增实现 `GameDataSource` 的 `AimMcpDataSource`（关闭 `allowWrite` / `allowCommands` 并保持白名单）替换 `MockDataSource` 即可。
