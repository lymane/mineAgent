import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { AdvisorService } from "../src/advisor-service.js";
import type { BridgeSessionEventFile, WorldIdentity } from "../src/contracts.js";
import { AdvisorError } from "../src/errors.js";
import { createMcpServer, notifyPendingPlayLogSummary } from "../src/mcp-server.js";
import { MockDataSource } from "../src/mock-data-source.js";
import {
  mergePlayLogIntoWorldMarkdown,
  PlayLogStore,
} from "../src/playlog.js";
import { computeWorkspaceId } from "../src/workspace.js";

const tempDirs: string[] = [];
function makeTempDir(prefix = "mineagent-lym14-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function writeSessionEvent(sessionsDir: string, event: BridgeSessionEventFile): void {
  const path = join(sessionsDir, `session-${event.sessionId}.json`);
  writeFileSync(path, JSON.stringify(event, null, 2) + "\n", "utf8");
}

describe("LYM-14 auto playlog", () => {
  it("tracks active session without premature finalization on reconnect, reload, or timeout and preserves pause-excluded timing", async () => {
    const workspaceDir = makeTempDir("mineagent-lym14-ws-");
    const sessionsDir = makeTempDir("mineagent-lym14-ev-");
    const source = new MockDataSource("default");
    const service = new AdvisorService(source, undefined, { workspaceDir, sessionEventsDir: sessionsDir });

    const p1 = await service.packGetProfile();
    const s1 = p1.sessionId;
    const world = p1.data.world;
    assert.equal(p1.data.playLog?.pendingSummaryCount, 0);

    // Record live note during gameplay.
    await service.playLogEdit({
      sessionId: s1,
      action: "note",
      completedItems: ["更换主电线为 HV 线缆"],
      issuesResolved: [{ topic: "供电跳闸", cause: "LV 线缆限流", resolution: "换为 HV 线缆" }],
      nextSteps: ["测试数字型采矿机满载运行"],
    });

    // Simulate brief reconnect (same sessionId) and /reload (dataRevision bump).
    source.bumpDataRevision();
    const p2 = await service.packGetProfile(s1);
    assert.equal(p2.sessionId, s1);
    assert.equal(p2.data.playLog?.pendingSummaryCount, 0);

    // Cannot finalize an active session before it ends.
    await assert.rejects(
      () => service.playLogEdit({ sessionId: s1, action: "save_summary", targetSessionId: s1, summary: "提前结束" }),
      (err: unknown) => err instanceof AdvisorError && err.code === "CONFLICT"
    );

    // Bridge emits normal exit event with pause-excluded timing.
    writeSessionEvent(sessionsDir, {
      schemaVersion: 1,
      sessionId: s1,
      instancePath: world.instancePath,
      savePath: world.savePath,
      saveFolder: world.displayName,
      status: "ended_normal",
      startedAt: "2026-12-30T08:00:00.000Z",
      lastHeartbeatAt: "2026-12-30T08:30:00.000Z",
      endedAt: "2026-12-30T08:30:00.000Z",
      timingPolicy: "exclude_singleplayer_pause",
      wallDurationSeconds: 1800,
      activePlaySeconds: 1500,
      pausedSeconds: 300,
      serverTicksElapsed: 30000,
      dataRevision: p2.dataRevision,
      questProgress: {
        available: true,
        teamId: "team-1",
        teamName: "Solo Builder",
        newlyCompleted: [
          {
            id: "7382910485719283746",
            title: "搭建自动化钻石生产线",
            chapter: "MineAgent 私人任务",
          },
        ],
        totalCompletedCount: 2,
        totalQuestCount: 5,
      },
    });

    // Re-enter world with new sessionId (simulating next play session).
    source.restartWorld();
    const p3 = await service.packGetProfile();
    assert.equal(p3.data.playLog?.pendingSummaryCount, 1);
    assert.deepEqual(p3.data.playLog?.pendingSessionIds, [s1]);

    const pendingList = await service.playLogList({ sessionId: p3.sessionId, status: "pending_summary" });
    assert.equal(pendingList.data.pendingSummaries.length, 1);
    const pending = pendingList.data.pendingSummaries[0]!;
    assert.equal(pending.exitKind, "normal_exit");
    assert.equal(pending.endTimeUncertain, false);
    assert.equal(pending.timingPolicy, "exclude_singleplayer_pause");
    assert.equal(pending.wallDurationSeconds, 1800);
    assert.equal(pending.activePlaySeconds, 1500);
    assert.equal(pending.pausedSeconds, 300);
    assert.equal(pending.questProgress?.newlyCompleted[0]?.id, "7382910485719283746");
    assert.deepEqual(pending.draftNotes?.completedItems, ["更换主电线为 HV 线缆"]);

    // Save summary inheriting draftNotes and questProgress.
    const saved = await service.playLogEdit({
      sessionId: p3.sessionId,
      action: "save_summary",
      targetSessionId: s1,
      summary: "修复供电并完成自动化钻石线阶段任务",
    });
    assert.equal(saved.data.duplicate, false);
    assert.equal(saved.data.session.status, "saved");
    assert.equal(saved.data.session.issuesResolved[0]?.cause, "LV 线缆限流");
    assert.equal(saved.data.session.nextSteps[0], "测试数字型采矿机满载运行");
    assert.ok(saved.data.worldArchiveMarkdownLine?.includes("不含暂停 5m"));
    assert.ok(saved.data.worldArchiveMarkdownLine?.includes("7382910485719283746"));

    // Searchable afterwards by keyword.
    const searched = await service.playLogList({ sessionId: p3.sessionId, query: "电线" });
    assert.equal(searched.data.entries.length, 1);
    assert.equal(searched.data.entries[0]?.sessionId, s1);
  });

  it("supports worlds without quests (no-quests scenario)", async () => {
    const workspaceDir = makeTempDir("mineagent-lym14-nq-ws-");
    const sessionsDir = makeTempDir("mineagent-lym14-nq-ev-");
    const source = new MockDataSource("no-quests");
    const service = new AdvisorService(source, undefined, { workspaceDir, sessionEventsDir: sessionsDir });

    const p1 = await service.packGetProfile();
    writeSessionEvent(sessionsDir, {
      schemaVersion: 1,
      sessionId: p1.sessionId,
      instancePath: p1.data.world.instancePath,
      savePath: p1.data.world.savePath,
      status: "ended_normal",
      startedAt: "2026-12-30T09:00:00.000Z",
      endedAt: "2026-12-30T09:10:00.000Z",
      timingPolicy: "exclude_singleplayer_pause",
      wallDurationSeconds: 600,
      activePlaySeconds: 600,
      pausedSeconds: 0,
      questProgress: {
        available: false,
        newlyCompleted: [],
        note: "FTB Quests not installed.",
      },
    });

    source.restartWorld();
    const p2 = await service.packGetProfile();
    assert.equal(p2.data.playLog?.pendingSummaryCount, 1);
    const saved = await service.playLogEdit({
      sessionId: p2.sessionId,
      action: "save_summary",
      summary: "无任务包模式下扩展熔炉阵列",
      completedItems: ["新增 4 台高炉"],
      openIssues: ["燃料输送偶尔断开"],
      nextSteps: ["补齐漏斗矿车"],
    });
    assert.equal(saved.data.session.status, "saved");
    assert.equal(saved.data.session.questProgress?.available, false);
    assert.deepEqual(saved.data.session.openIssues, ["燃料输送偶尔断开"]);
  });

  it("marks abnormal exits without end event as endTimeUncertain=true", async () => {
    const workspaceDir = makeTempDir("mineagent-lym14-abn-ws-");
    const sessionsDir = makeTempDir("mineagent-lym14-abn-ev-");
    const source = new MockDataSource("default");
    const service = new AdvisorService(source, undefined, { workspaceDir, sessionEventsDir: sessionsDir });

    const p1 = await service.packGetProfile();
    const s1 = p1.sessionId;
    writeSessionEvent(sessionsDir, {
      schemaVersion: 1,
      sessionId: s1,
      instancePath: p1.data.world.instancePath,
      savePath: p1.data.world.savePath,
      status: "active",
      startedAt: "2026-12-30T10:00:00.000Z",
      lastHeartbeatAt: "2026-12-30T10:12:00.000Z",
      endedAt: null,
      timingPolicy: "exclude_singleplayer_pause",
      wallDurationSeconds: 720,
      activePlaySeconds: 660,
      pausedSeconds: 60,
    });

    // Crash / restart into a new session without ended_normal.
    source.restartWorld();
    const p2 = await service.packGetProfile();
    assert.equal(p2.data.playLog?.pendingSummaryCount, 1);

    const list = await service.playLogList({ sessionId: p2.sessionId, status: "pending_summary" });
    const abn = list.data.pendingSummaries[0]!;
    assert.equal(abn.exitKind, "abnormal_exit");
    assert.equal(abn.endTimeUncertain, true);
    assert.equal(abn.endedAt, null);
    assert.equal(abn.lastHeartbeatAt, "2026-12-30T10:12:00.000Z");

    const saved = await service.playLogEdit({
      sessionId: p2.sessionId,
      action: "save_summary",
      targetSessionId: s1,
      summary: "客户端闪退后补记",
    });
    assert.equal(saved.data.session.endTimeUncertain, true);
    assert.ok(saved.data.worldArchiveMarkdownLine?.includes("异常退出·结束时间不确定"));
  });

  it("backfills summary after assistant restart and deduplicates repeated exit notifications and save_summary calls", async () => {
    const workspaceDir = makeTempDir("mineagent-lym14-restart-ws-");
    const sessionsDir = makeTempDir("mineagent-lym14-restart-ev-");
    const source = new MockDataSource("default");

    // First assistant process records draft note.
    const service1 = new AdvisorService(source, undefined, { workspaceDir, sessionEventsDir: sessionsDir });
    const p1 = await service1.packGetProfile();
    const s1 = p1.sessionId;
    await service1.playLogEdit({
      sessionId: s1,
      action: "note",
      completedItems: ["接通 AE2 控制器"],
      nextSteps: ["补齐存储元件"],
    });

    // Assistant is closed when the game exits and writes ended_normal.
    const exitEvent: BridgeSessionEventFile = {
      schemaVersion: 1,
      sessionId: s1,
      instancePath: p1.data.world.instancePath,
      savePath: p1.data.world.savePath,
      status: "ended_normal",
      startedAt: "2026-12-30T11:00:00.000Z",
      endedAt: "2026-12-30T11:20:00.000Z",
      timingPolicy: "exclude_singleplayer_pause",
      wallDurationSeconds: 1200,
      activePlaySeconds: 1200,
      pausedSeconds: 0,
    };
    writeSessionEvent(sessionsDir, exitEvent);

    // Restart a brand-new AdvisorService instance and re-enter world A with session S2.
    source.restartWorld();
    const service2 = new AdvisorService(source, undefined, { workspaceDir, sessionEventsDir: sessionsDir });
    const p2 = await service2.packGetProfile();
    assert.equal(p2.data.playLog?.pendingSummaryCount, 1);

    // Duplicate exit event delivery before save does not duplicate.
    await service2.ingestBridgeSessionEvent(p2.data.world, exitEvent, p2.sessionId);
    const listBeforeSave = await service2.playLogList({ sessionId: p2.sessionId, status: "pending_summary" });
    assert.equal(listBeforeSave.data.pendingSummaries.length, 1);

    const save1 = await service2.playLogEdit({
      sessionId: p2.sessionId,
      action: "save_summary",
      targetSessionId: s1,
      summary: "AE2 控制器上线",
    });
    assert.equal(save1.data.duplicate, false);

    // Repeating save_summary returns duplicate: true and keeps only one record.
    const save2 = await service2.playLogEdit({
      sessionId: p2.sessionId,
      action: "save_summary",
      targetSessionId: s1,
      summary: "AE2 控制器上线",
    });
    assert.equal(save2.data.duplicate, true);
    assert.equal(save2.data.revision, save1.data.revision);

    // Replaying ended_normal after save MUST NOT revert saved -> pending_summary.
    await service2.ingestBridgeSessionEvent(p2.data.world, exitEvent, p2.sessionId);
    const listAfter = await service2.playLogList({ sessionId: p2.sessionId, status: "saved" });
    assert.equal(listAfter.data.entries.length, 1);
    assert.equal(listAfter.data.pendingSummaries.length, 0);
  });

  it("retries safely after atomic write failure without corrupting existing archive", async () => {
    const workspaceDir = makeTempDir("mineagent-lym14-fail-ws-");
    const sessionsDir = makeTempDir("mineagent-lym14-fail-ev-");
    let failNextWrite = false;
    const store = new PlayLogStore({
      baseDir: workspaceDir,
      sessionEventsDir: sessionsDir,
      writeFileAtomic: (filePath, content) => {
        if (failNextWrite) {
          throw new Error("EIO: simulated disk write failure");
        }
        writeFileSync(filePath, content, "utf8");
      },
    });
    // Ensure directory exists before first non-failing write in test helper.
    const source = new MockDataSource("default");
    const service = new AdvisorService(source, undefined, {
      workspaceDir,
      sessionEventsDir: sessionsDir,
      playLogStore: store,
    });
    const p1 = await service.packGetProfile();
    const s1 = p1.sessionId;
    writeSessionEvent(sessionsDir, {
      schemaVersion: 1,
      sessionId: s1,
      instancePath: p1.data.world.instancePath,
      savePath: p1.data.world.savePath,
      status: "ended_normal",
      startedAt: "2026-12-30T12:00:00.000Z",
      endedAt: "2026-12-30T12:15:00.000Z",
      timingPolicy: "exclude_singleplayer_pause",
      wallDurationSeconds: 900,
      activePlaySeconds: 900,
      pausedSeconds: 0,
    });

    // Wait: let store use default atomic write first for dir creation by doing a normal store sync,
    // then fail only on saveSummary.
    const normalStore = new PlayLogStore({ baseDir: workspaceDir, sessionEventsDir: sessionsDir });
    source.restartWorld();
    const serviceWarm = new AdvisorService(source, undefined, {
      workspaceDir,
      sessionEventsDir: sessionsDir,
      playLogStore: normalStore,
    });
    const p2 = await serviceWarm.packGetProfile();
    assert.equal(p2.data.playLog?.pendingSummaryCount, 1);

    const beforeJson = readFileSync(normalStore.getArchivePath(p2.data.world), "utf8");
    failNextWrite = true;
    await assert.rejects(
      () => store.saveSummary(p2.data.world, { action: "save_summary", targetSessionId: s1, summary: "写入失败重试" }),
      /EIO/
    );
    // Original file on disk is untouched and session remains pending_summary.
    assert.equal(readFileSync(normalStore.getArchivePath(p2.data.world), "utf8"), beforeJson);

    failNextWrite = false;
    const retryRes = await store.saveSummary(p2.data.world, {
      action: "save_summary",
      targetSessionId: s1,
      summary: "写入失败后重试成功",
    });
    assert.equal(retryRes.duplicate, false);
    assert.equal(retryRes.session.status, "saved");
    const afterList = await normalStore.list(p2.data.world, { status: "saved" });
    assert.equal(afterList.entries.length, 1);
  });

  it("isolates timelines across save switches (A -> B -> A), enforces do-not-record skip, and blocks sensitive payloads", async () => {
    const workspaceDir = makeTempDir("mineagent-lym14-iso-ws-");
    const sessionsDir = makeTempDir("mineagent-lym14-iso-ev-");
    const sourceA = new MockDataSource("default");
    const sourceB = new MockDataSource("same-name-alt");
    const serviceA = new AdvisorService(sourceA, undefined, { workspaceDir, sessionEventsDir: sessionsDir });
    const serviceB = new AdvisorService(sourceB, undefined, { workspaceDir, sessionEventsDir: sessionsDir });

    const pA = await serviceA.packGetProfile();
    writeSessionEvent(sessionsDir, {
      schemaVersion: 1,
      sessionId: pA.sessionId,
      instancePath: pA.data.world.instancePath,
      savePath: pA.data.world.savePath,
      status: "ended_normal",
      startedAt: "2026-12-30T13:00:00.000Z",
      endedAt: "2026-12-30T13:10:00.000Z",
      timingPolicy: "exclude_singleplayer_pause",
      wallDurationSeconds: 600,
      activePlaySeconds: 600,
      pausedSeconds: 0,
    });

    // Switch to world B (same displayName, different instancePath).
    const pB = await serviceB.packGetProfile();
    assert.notEqual(pA.worldId, pB.worldId);
    assert.equal(pB.data.playLog?.pendingSummaryCount, 0);
    const listB = await serviceB.playLogList({ sessionId: pB.sessionId });
    assert.equal(listB.data.pendingSummaries.length, 0);

    // User says "别记" in world B.
    await serviceB.playLogEdit({
      sessionId: pB.sessionId,
      action: "note",
      completedItems: ["临时测试不应该保留"],
    });
    const skipped = await serviceB.playLogEdit({
      sessionId: pB.sessionId,
      action: "skip",
      targetSessionId: pB.sessionId,
      reason: "user_do_not_record",
    });
    assert.equal(skipped.data.session.status, "skipped");
    assert.equal(skipped.data.session.draftNotes, undefined);

    const listBAfterSkip = await serviceB.playLogList({ sessionId: pB.sessionId });
    assert.equal(listBAfterSkip.data.entries.length, 0);
    assert.equal(listBAfterSkip.data.skippedCount, 1);

    // Return to world A -> world A's pending summary is preserved cleanly.
    sourceA.restartWorld();
    const pA2 = await serviceA.packGetProfile();
    assert.equal(pA2.data.playLog?.pendingSummaryCount, 1);
    assert.equal(pA2.data.playLog?.pendingSessionIds[0], pA.sessionId);

    // Sensitive payloads are rejected.
    const disallowedSamples = [
      "Authorization: Bearer abcdef1234567890",
      "连接配置在 mineagent.json 中",
      "player=Steve selected=0\nslot0: minecraft:iron_ingot x64\nslot1: minecraft:cobblestone x32",
      "用户：帮我看看\n助手：好的，我先检查\n用户：再看看熔炉",
    ];
    for (const sample of disallowedSamples) {
      await assert.rejects(
        () => serviceA.playLogEdit({ sessionId: pA2.sessionId, action: "note", summary: sample }),
        (err: unknown) => err instanceof AdvisorError && err.code === "INVALID_ARGUMENT"
      );
    }

    // Existing regions.json / networks.json in the same worldId folder are untouched.
    const worldDir = join(workspaceDir, computeWorkspaceId(pA.data.world as WorldIdentity));
    await serviceA.regionEdit({
      sessionId: pA2.sessionId,
      expectedRevision: 0,
      target: "waypoint",
      action: "create",
      name: "主基地",
      dimension: "minecraft:overworld",
      position: { x: 1, y: 64, z: 2 },
    });
    const regionsBefore = readFileSync(join(worldDir, "regions.json"), "utf8");
    await serviceA.playLogEdit({
      sessionId: pA2.sessionId,
      action: "save_summary",
      targetSessionId: pA.sessionId,
      summary: "兼容性验证",
    });
    assert.equal(readFileSync(join(worldDir, "regions.json"), "utf8"), regionsBefore);
  });

  it("merges saved playlog entries into existing WORLD.md idempotently while preserving custom sections", () => {
    const existing = [
      "# 主基地 · ws_test123456",
      "",
      "- **存档标识**：`ws_test123456`（`My Tech World`）",
      "- **已建设施**：高炉两台（玩家手动备注）",
      "- **当前目标**：完成 AE2 自动化",
      "",
      "## 历史记录",
      "",
      "- [2026-12-29] 旧记录务必保留",
      "",
      "## 我的自定义小节",
      "",
      "这里有玩家自己的笔记。",
      "",
    ].join("\n");

    const record = {
      sessionId: "sess-xyz",
      worldId: "ws_test123456",
      status: "saved" as const,
      exitKind: "normal_exit" as const,
      endTimeUncertain: false,
      startedAt: "2026-12-30T08:00:00.000Z",
      endedAt: "2026-12-30T08:25:00.000Z",
      timingPolicy: "exclude_singleplayer_pause" as const,
      wallDurationSeconds: 1500,
      activePlaySeconds: 1200,
      pausedSeconds: 300,
      completedItems: ["升级压片机"],
      issuesResolved: [{ cause: "电力不足", resolution: "扩容风力发电" }],
      openIssues: [],
      nextSteps: ["搭建自动筛矿"],
      summary: "电力扩容完成",
    };

    const merged1 = mergePlayLogIntoWorldMarkdown(existing, record);
    assert.equal(merged1.added, true);
    assert.ok(merged1.markdown.includes("高炉两台（玩家手动备注）"));
    assert.ok(merged1.markdown.includes("- [2026-12-29] 旧记录务必保留"));
    assert.ok(merged1.markdown.includes("## 我的自定义小节"));
    assert.ok(merged1.markdown.includes("这里有玩家自己的笔记。"));
    assert.ok(merged1.markdown.includes("session:sess-xyz"));

    const merged2 = mergePlayLogIntoWorldMarkdown(merged1.markdown, record);
    assert.equal(merged2.added, false);
    assert.equal(merged2.markdown, merged1.markdown);
  });

  it("exposes playlog_list and playlog_edit over MCP and sends logging notification for pending sessions", async () => {
    const workspaceDir = makeTempDir("mineagent-lym14-mcp-ws-");
    const sessionsDir = makeTempDir("mineagent-lym14-mcp-ev-");
    const source = new MockDataSource("default");
    const service = new AdvisorService(source, undefined, { workspaceDir, sessionEventsDir: sessionsDir });
    const server = createMcpServer(service);
    const client = new Client({ name: "mineagent-playlog-test", version: "0.1.0" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);
    try {
      const p1 = await service.packGetProfile();
      writeSessionEvent(sessionsDir, {
        schemaVersion: 1,
        sessionId: p1.sessionId,
        instancePath: p1.data.world.instancePath,
        savePath: p1.data.world.savePath,
        status: "ended_normal",
        startedAt: "2026-12-30T14:00:00.000Z",
        endedAt: "2026-12-30T14:05:00.000Z",
        timingPolicy: "exclude_singleplayer_pause",
        wallDurationSeconds: 300,
        activePlaySeconds: 300,
        pausedSeconds: 0,
      });
      const pending = await service.pollSessionEventsForWorld(p1.data.world, p1.sessionId);
      assert.equal(pending.length, 1);
      await notifyPendingPlayLogSummary(server, pending[0]!);

      const listRes = await client.callTool({ name: "playlog_list", arguments: { status: "pending_summary" } });
      assert.equal("isError" in listRes && listRes.isError === true, false);
      const editRes = await client.callTool({
        name: "playlog_edit",
        arguments: {
          action: "save_summary",
          targetSessionId: p1.sessionId,
          summary: "MCP 链路验证",
          completedItems: ["测试游玩日志写入"],
        },
      });
      assert.equal("isError" in editRes && editRes.isError === true, false);
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });
});
