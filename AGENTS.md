# MineAgent 协作指南

## 从 Linear 领单

1. 读工单描述、评论、关联 PR 和验收项。每单只由一位 agent 执行。Codex 拆单并用 Delegate 委派给 Antigravity（agy），Assignee 保留给人。派单状态为 Todo，等用户通知 agy 领单。
2. 若已有其他人认领，先协调。领单时改为 In Progress，在工单留言写明执行者、实施方案和验证计划。遇到架构取舍、验收口径不清或需要扩大范围时，在工单提问，等确认后再做相关改动。
3. 在 [lymane/mineAgent](https://github.com/lymane/mineAgent) 检查 `git status -sb`，保护已有改动。新单执行 `git fetch origin`，从 `origin/main` 建分支，例如 `git switch -c fix/lym-5-preview origin/main`。替换为本单编号和主题，返工沿用原 PR 分支。

## 按改动选入口

MCP 客户端调用 Advisor，Advisor 通过 Bridge 读取运行中的 Minecraft 世界，也可用 mock 数据离线测试。

- `advisor/` 是 TypeScript 服务。工具参数从 `src/mcp-server.ts` 查起，业务逻辑看 `src/advisor-service.ts`，数据约定看 `src/contracts.ts`，回归用例在 `test/`。
- `bridge-mod/` 是 NeoForge Mod。游戏侧工具从 `src/main/java/dev/mineagent/bridge/ToolRegistry.java` 查起。跨端改动同时核对 Advisor 请求、Bridge 返回值及错误处理。
- 验证清单和记录已迁移至 Linear MineAgent 项目。使用 Linear MCP 的 `list_documents` 搜索文档标题，再用 `get_document` 读取，例如 `v0.6-verification`。
- `skills/` 存放助手操作指南。工具参数、使用顺序或确认流程变化时，核对 [MineAgent 技能](skills/mineagent/SKILL.md) 及相关示例。

## 验证与边界

每条命令均从仓库根目录的 PowerShell 7 开始。跨端改动两项都跑，纯文档改动核对路径、命令和示例。

- Advisor 用 Node.js 20+ 和项目指定的 pnpm。首次在 `advisor/` 执行 `pnpm install`，回到根目录运行 `cd advisor && pnpm test`，包含编译和测试。
- Bridge 用 JDK 21+，运行 `pwsh -File .\bridge-mod\build.ps1`。默认产物在 `bridge-mod/build/`。若本机路径不同，用 `-Libraries` 指向启动器 libraries，`-ModLibs` 指向实例 mods。跳过可选适配器时注明缺失的覆盖范围。
- 涉及游戏行为，用获准的私人单机存档副本按清单复测。记录整合包、Mod 版本、Advisor 提交、操作、预期与实测。缺环境时写明阻塞和待实机步骤，分别报告离线测试、编译和实机结论。
- **Codex 没有游戏实机环境**，无法完整复测游戏内行为，只能做代码层面的测试（单元测试、编译、mock 离线验证、代码审查）。Codex 验收时不得把代码层面通过表述为实机通过；涉及 `needs:in-game-verify` 的验收项，必须明确标注「待实机复测」，由具备实机环境的一方（用户或 agy）完成后再确认。派单时 Codex 应把实机复测步骤写进工单验收项，方便执行方照单复测。
- 安装 Mod（含 `-InstallTo`）、修改玩家存档前先取得授权。遵守游戏内确认流程，例如样板输出先 preview，经玩家同意后再 confirm。禁止提交或在日志、评论中贴出令牌、私人存档及本机连接配置。

## 交付与验收

1. 只提交本单相关文件。推送工作分支，向 `main` 提 PR，标题或正文带实际工单 ID，例如 `[LYM-5] 修复样板预览缺省参数`。禁止直推 main、合并 PR 或启用自动合并。
2. 执行者在工单留言，列出 PR 链接、改动和文件清单、每项验收证据、测试命令与结果、剩余风险和待实机项。默认用简体中文，向用户说明时先用简单的话讲结果和下一步，按需展开细节。
3. 用户通知 agy 完工后，Codex 读评论和 PR、复跑相关测试、逐项核验（仅代码层面，见上）。通过则留言并改为 In Review，等用户确认；含实机验收项的单，留言中须单列待实机复测项，不得默认视为已通过。未通过则逐条写明复现步骤、实际与预期，退回 Todo 交 agy 修复。Done 由用户确认处理。
