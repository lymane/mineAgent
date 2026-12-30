import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  AdvisorService,
  AimMcpDataSource,
  MockDataSource,
  createMcpServer,
  parseBridgeQuestsJson,
  type PrivateQuestManageResult,
  type QuestPlanResult,
} from "../src/index.js";

function makeBridgeJsonRpcMockFetch(options: {
  tools: Array<{ name: string; description: string; inputSchema: Record<string, unknown> }>;
  onCallTool: (name: string, args: Record<string, unknown>) => { isError?: boolean; text: string };
  hasFtbQuests?: boolean;
  openToLan?: boolean;
  worldSave?: string;
}): typeof fetch {
  const hasFtbQuests = options.hasFtbQuests ?? true;
  const openToLan = options.openToLan ?? false;
  const worldSave = options.worldSave ?? "SaveA";

  return async (input, init) => {
    const url = String(input);
    if (url.endsWith("/health")) {
      return new Response(JSON.stringify({ ok: true, name: "mineagent-bridge", version: "0.6.0" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    const body = JSON.parse(String(init?.body ?? "{}")) as {
      id?: number | string;
      method: string;
      params?: { name?: string; arguments?: Record<string, unknown> };
    };
    const reply = (result: unknown) =>
      new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id ?? 1, result }), {
        status: 200,
        headers: {
          "content-type": "application/json",
          "mcp-session-id": "bridge-sess-lym13",
        },
      });

    if (body.method === "initialize") {
      return reply({
        protocolVersion: "2025-03-26",
        serverInfo: { name: "mineagent-bridge", version: "0.6.0" },
        capabilities: { tools: {} },
      });
    }
    if (body.method === "notifications/initialized") {
      return new Response("", { status: 202 });
    }
    if (body.method === "tools/list") {
      return reply({ tools: options.tools });
    }
    if (body.method === "tools/call") {
      const toolName = body.params?.name ?? "";
      const toolArgs = body.params?.arguments ?? {};
      if (toolName === "mc_status") {
        return reply({
          content: [
            {
              type: "text",
              text: JSON.stringify({
                dist: "client",
                running: true,
                version: "1.21.1",
                dataRevision: 1,
                openToLan,
                world: "minecraft:overworld",
                worldSessionId: `ws-${worldSave}`,
                saveFolder: worldSave,
                players: [{ name: "Builder", dim: "minecraft:overworld", x: 0, y: 64, z: 0 }],
                bridge: { id: "mineagent", name: "mineagent-bridge", version: "0.6.0" },
              }),
            },
          ],
        });
      }
      if (toolName === "mc_knowledge") {
        return reply({
          content: [
            {
              type: "text",
              text: JSON.stringify({
                mcVersion: "1.21.1",
                loader: "neoforge",
                loaderVersion: "21.1.0",
                mods: hasFtbQuests ? [{ id: "ftbquests", version: "2101.1.30" }] : [],
                dimensions: [{ id: "minecraft:overworld", minY: -64, maxY: 319 }],
              }),
            },
          ],
        });
      }
      const res = options.onCallTool(toolName, toolArgs);
      return reply({
        isError: res.isError ?? false,
        content: [{ type: "text", text: res.text }],
      });
    }
    return new Response("not found", { status: 404 });
  };
}

describe("LYM-13 private FTB Quests chapter management", () => {
  it("creates idempotently with pack prerequisite + all/any semantics, item task and checkmark task", async () => {
    const source = new MockDataSource("default");
    const service = new AdvisorService(source, undefined, { enablePrivateQuestTools: true });
    const profile = await service.packGetProfile();
    assert.ok(profile.data.capabilities.includes("quests.private"));

    // Read pack quests first; preserve exact 64-bit Java long ID string.
    const packPlan = await service.questPlanPath({ sessionId: profile.sessionId });
    const packPrereqId = "7382910485719283745"; // completed pack quest
    assert.ok(packPlan.data.nodes.some((n) => n.id === packPrereqId && n.completed));

    const specs = [
      {
        key: "diamond_stock",
        title: "备齐 64 颗钻石",
        dependencyMode: "all" as const,
        dependencies: [packPrereqId],
        tasks: [{ type: "item" as const, itemId: "minecraft:diamond", count: 64, consumeItems: false }],
      },
      {
        key: "diamond_line",
        title: "搭建自动化钻石生产线",
        subtitle: "全自动持续产钻并进入 ME 网络",
        description: [
          "无需手动操作即可生产，钻石自动进入 ME 网络，连续运行 5 分钟无堵塞。",
          "可请求 MineAgent 协助检查，也可自行确认完成。",
        ],
        dependencyMode: "any" as const,
        dependencies: ["diamond_stock", packPrereqId],
        tasks: [{ type: "checkmark" as const, title: "产线验收确认" }],
      },
    ];

    const first = await service.questPrivateManage({
      action: "upsert",
      sessionId: profile.sessionId,
      quests: specs,
    });
    assert.equal(first.data.status, "ok");
    assert.equal(first.data.applied, true);
    assert.ok(first.data.chapterId);
    assert.equal(first.data.quests.length, 2);
    assert.deepEqual(
      first.data.results?.map((r) => r.status),
      ["created", "created"]
    );

    const stockQuest = first.data.quests.find((q) => q.key === "diamond_stock")!;
    const lineQuest = first.data.quests.find((q) => q.key === "diamond_line")!;
    assert.equal(typeof stockQuest.id, "string");
    assert.equal(stockQuest.dependencyMode, "all");
    assert.deepEqual(stockQuest.dependencies, [packPrereqId]);
    assert.equal(stockQuest.unlocked, true);
    assert.equal(stockQuest.tasks?.[0]?.type, "item");
    assert.equal(stockQuest.tasks?.[0]?.count, 64);
    assert.equal(stockQuest.tasks?.[0]?.consumeItems, false);

    assert.equal(lineQuest.dependencyMode, "any");
    assert.deepEqual(lineQuest.dependencies, [stockQuest.id, packPrereqId]);
    assert.equal(lineQuest.unlocked, true);
    assert.equal(lineQuest.description?.length, 2);
    assert.equal(lineQuest.tasks?.[0]?.type, "checkmark");

    // Repeat identical request -> reuses same chapter & quest IDs, zero duplicates.
    const second = await service.questPrivateManage({
      action: "upsert",
      sessionId: profile.sessionId,
      quests: specs,
    });
    assert.equal(second.data.chapterId, first.data.chapterId);
    assert.equal(second.data.quests.length, 2);
    assert.equal(second.data.applied, false);
    assert.deepEqual(
      second.data.results?.map((r) => r.status),
      ["unchanged", "unchanged"]
    );

    // Pack quests remain intact and unmodified.
    const afterPlan = await service.questPlanPath({ sessionId: profile.sessionId });
    assert.equal(afterPlan.data.totalNodeCount, packPlan.data.totalNodeCount + 2);
    const privateOnly = await service.questPlanPath({ sessionId: profile.sessionId, privateOnly: true });
    assert.equal(privateOnly.data.nodes.length, 2);
    assert.equal(privateOnly.data.appliedFilters.privateOnly, true);
  });

  it("rejects checkmark quests without observable acceptance criteria description", async () => {
    const source = new MockDataSource("default");
    const service = new AdvisorService(source, undefined, { enablePrivateQuestTools: true });
    const profile = await service.packGetProfile();

    await assert.rejects(
      () =>
        service.questPrivateManage({
          action: "upsert",
          sessionId: profile.sessionId,
          quests: [
            {
              key: "empty_desc",
              title: "无验收描述的产线任务",
              tasks: [{ type: "checkmark" }],
            },
          ],
        }),
      (err: unknown) => (err as { code?: string }).code === "INVALID_ARGUMENT"
    );
  });

  it("reads back manual/offline progress and isolates saves A -> B -> A", async () => {
    const source = new MockDataSource("default");
    const service = new AdvisorService(source, undefined, { enablePrivateQuestTools: true });
    const profileA = await service.packGetProfile();

    const createdA = await service.questPrivateManage({
      action: "upsert",
      sessionId: profileA.sessionId,
      quests: [
        {
          key: "diamond_stock",
          title: "获得 64 个钻石",
          tasks: [{ type: "item", itemId: "minecraft:diamond", count: 64 }],
        },
        {
          key: "diamond_line",
          title: "自动化钻石产线",
          description: ["连续运行 5 分钟无堵塞，钻石进入 ME 网络。"],
          dependencies: ["diamond_stock"],
          tasks: [{ type: "checkmark" }],
        },
      ],
    });
    const stockId = createdA.data.quests.find((q) => q.key === "diamond_stock")!.id;
    const lineId = createdA.data.quests.find((q) => q.key === "diamond_line")!.id;

    // Simulate closing Advisor and player completing both tasks natively inside FTB Quests.
    assert.equal(source.completeMockQuestManually(stockId), true);
    assert.equal(source.completeMockQuestManually(lineId), true);

    const readbackA = await service.questPlanPath({ sessionId: profileA.sessionId, privateOnly: true });
    assert.ok(readbackA.data.nodes.every((n) => n.completed));

    // Switch to another save B on the same pack path structure -> must NOT see A's private quests.
    source.switchScenario("same-name-alt-save");
    const profileB = await service.packGetProfile();
    assert.notEqual(profileB.worldId, profileA.worldId);
    const getB = await service.questPrivateManage({ action: "get", sessionId: profileB.sessionId });
    assert.equal(getB.data.quests.length, 0);
    assert.equal(getB.data.chapterId, null);

    // Switch back to save A -> private quests and completed progress are preserved.
    source.switchScenario("default");
    const profileA2 = await service.packGetProfile();
    assert.equal(profileA2.worldId, profileA.worldId);
    const getA2 = await service.questPrivateManage({ action: "get", sessionId: profileA2.sessionId });
    assert.equal(getA2.data.quests.length, 2);
    assert.ok(getA2.data.quests.every((q) => q.completed));

    // A confirmation token issued on save A must be rejected after switching to save B (or a new session).
    const extraA = await service.questPrivateManage({
      action: "upsert",
      sessionId: profileA2.sessionId,
      quests: [
        {
          key: "cross_save_check",
          title: "跨档令牌隔离校验",
          description: ["验证跨存档令牌失效"],
          tasks: [{ type: "checkmark" }],
        },
      ],
    });
    const extraQuestId = extraA.data.quests.find((q) => q.key === "cross_save_check")!.id;
    const tokenRes = await service.questPrivateManage({
      action: "complete_checkmark",
      sessionId: profileA2.sessionId,
      questId: extraQuestId,
      evidenceSummary: ["已核实全部条件"],
      unverifiedChecks: [],
      playerConfirmed: false,
    });
    const tokenFromA = tokenRes.data.confirmationToken!;
    assert.ok(tokenFromA);

    source.switchScenario("same-name-alt-save");
    const profileB2 = await service.packGetProfile();
    const createdB = await service.questPrivateManage({
      action: "upsert",
      sessionId: profileB2.sessionId,
      quests: [
        {
          key: "b_only_check",
          title: "存档 B 独立任务",
          description: ["验证不接受存档 A 令牌"],
          tasks: [{ type: "checkmark" }],
        },
      ],
    });
    const questIdB = createdB.data.quests[0]!.id;
    await assert.rejects(
      () =>
        service.questPrivateManage({
          action: "complete_checkmark",
          sessionId: profileB2.sessionId,
          questId: questIdB,
          evidenceSummary: ["已核实全部条件"],
          unverifiedChecks: [],
          playerConfirmed: true,
          confirmationToken: tokenFromA,
        }),
      (err: unknown) => {
        const code = (err as { code?: string }).code;
        return code === "SESSION_EXPIRED" || code === "CONFLICT";
      }
    );
    const verifyB = await service.questPrivateManage({ action: "get", sessionId: profileB2.sessionId });
    assert.equal(verifyB.data.quests[0]?.completed, false);
  });

  it("enforces evidence gate, two-step single-use confirmation, save binding, and readback verification", async () => {
    const source = new MockDataSource("default");
    const service = new AdvisorService(source, undefined, { enablePrivateQuestTools: true });
    const profile = await service.packGetProfile();

    const created = await service.questPrivateManage({
      action: "upsert",
      sessionId: profile.sessionId,
      quests: [
        {
          key: "diamond_item",
          title: "获得 64 个钻石",
          tasks: [{ type: "item", itemId: "minecraft:diamond", count: 64 }],
        },
        {
          key: "diamond_line",
          title: "自动化钻石产线",
          description: ["无需手动操作，连续运行 5 分钟无堵塞，自动入 ME。"],
          tasks: [{ type: "checkmark" }],
        },
        {
          key: "other_line",
          title: "自动化铁锭产线",
          description: ["持续产出铁锭并进入 ME。"],
          tasks: [{ type: "checkmark" }],
        },
      ],
    });
    const itemQuest = created.data.quests.find((q) => q.key === "diamond_item")!;
    const lineQuest = created.data.quests.find((q) => q.key === "diamond_line")!;
    const otherQuest = created.data.quests.find((q) => q.key === "other_line")!;

    // 1. Read-only inspection never mutates progress.
    await service.questPrivateManage({ action: "get", sessionId: profile.sessionId });
    await service.questPlanPath({ sessionId: profile.sessionId, privateOnly: true });
    assert.equal(
      (await service.questPrivateManage({ action: "get", sessionId: profile.sessionId })).data.quests.every(
        (q) => !q.completed
      ),
      true
    );

    // 2. Pack quest and ItemTask are refused for assisted completion.
    await assert.rejects(
      () =>
        service.questPrivateManage({
          action: "complete_checkmark",
          sessionId: profile.sessionId,
          questId: "7382910485719283746",
          evidenceSummary: ["test"],
          playerConfirmed: true,
        }),
      (err: unknown) => (err as { code?: string }).code === "INVALID_ARGUMENT"
    );
    await assert.rejects(
      () =>
        service.questPrivateManage({
          action: "complete_checkmark",
          sessionId: profile.sessionId,
          questId: itemQuest.id,
          evidenceSummary: ["库存有 64 颗钻石"],
        }),
      (err: unknown) => (err as { code?: string }).code === "INVALID_ARGUMENT"
    );

    // 3. Only inventory / incomplete scan -> insufficient_evidence, progress unchanged.
    const insufficient = await service.questPrivateManage({
      action: "complete_checkmark",
      sessionId: profile.sessionId,
      questId: lineQuest.id,
      evidenceSummary: ["AE2 库存中现有 128 颗钻石"],
      unverifiedChecks: ["未验证是否无人值守持续运行 5 分钟无堵塞", "部分区块未加载，扫描范围不足"],
    });
    assert.equal(insufficient.data.status, "insufficient_evidence");
    assert.equal(insufficient.data.applied, false);
    assert.equal(insufficient.data.confirmationToken, undefined);

    // 4. Sufficient evidence without confirmation -> issues single-use token, progress unchanged.
    const needConfirm = await service.questPrivateManage({
      action: "complete_checkmark",
      sessionId: profile.sessionId,
      questId: lineQuest.id,
      evidenceSummary: ["已扫描完整产线区域", "机器连续产出且钻石持续流入 ME 网络 5 分钟无堵塞"],
      unverifiedChecks: [],
      playerConfirmed: false,
    });
    assert.equal(needConfirm.data.status, "confirmation_required");
    assert.equal(needConfirm.data.applied, false);
    assert.equal(needConfirm.data.requiresConfirmation, true);
    const token = needConfirm.data.confirmationToken!;
    assert.ok(token);

    const stillPending = await service.questPrivateManage({ action: "get", sessionId: profile.sessionId });
    assert.equal(stillPending.data.quests.find((q) => q.id === lineQuest.id)?.completed, false);

    // 5. Explicit confirmation with valid token -> completes ONLY target task, verified by readback.
    const done = await service.questPrivateManage({
      action: "complete_checkmark",
      sessionId: profile.sessionId,
      questId: lineQuest.id,
      evidenceSummary: ["已扫描完整产线区域", "机器连续产出且钻石持续流入 ME 网络 5 分钟无堵塞"],
      unverifiedChecks: [],
      playerConfirmed: true,
      confirmationToken: token,
    });
    assert.equal(done.data.status, "completed");
    assert.equal(done.data.applied, true);
    assert.equal(done.data.verifiedByReadback, true);
    assert.equal(done.data.readback?.questId, lineQuest.id);
    assert.equal(done.data.readback?.taskCompleted, true);
    assert.equal(done.data.readback?.questCompleted, true);

    const after = await service.questPrivateManage({ action: "get", sessionId: profile.sessionId });
    assert.equal(after.data.quests.find((q) => q.id === lineQuest.id)?.completed, true);
    assert.equal(after.data.quests.find((q) => q.id === otherQuest.id)?.completed, false);
    assert.equal(after.data.quests.find((q) => q.id === itemQuest.id)?.completed, false);

    // 6. Reusing the same confirmation token on another quest is rejected (CONFLICT).
    await assert.rejects(
      () =>
        service.questPrivateManage({
          action: "complete_checkmark",
          sessionId: profile.sessionId,
          questId: otherQuest.id,
          evidenceSummary: ["ok"],
          playerConfirmed: true,
          confirmationToken: token,
        }),
      (err: unknown) => (err as { code?: string }).code === "CONFLICT"
    );

    // 7. Re-calling on already completed task reports already_completed without error.
    const dup = await service.questPrivateManage({
      action: "complete_checkmark",
      sessionId: profile.sessionId,
      questId: lineQuest.id,
      evidenceSummary: ["ok"],
    });
    assert.equal(dup.data.status, "already_completed");
    assert.equal(dup.data.applied, false);
  });

  it("returns CAPABILITY_UNAVAILABLE when FTB Quests is absent", async () => {
    const source = new MockDataSource("no-quests");
    const service = new AdvisorService(source, undefined, { enablePrivateQuestTools: true });
    const profile = await service.packGetProfile();
    assert.equal(profile.data.capabilities.includes("quests.progress"), false);
    assert.equal(profile.data.capabilities.includes("quests.private"), false);

    await assert.rejects(
      () => service.questPrivateManage({ action: "get", sessionId: profile.sessionId }),
      (err: unknown) => {
        const e = err as { code?: string; message?: string };
        return e.code === "CAPABILITY_UNAVAILABLE" && Boolean(e.message?.includes("chat"));
      }
    );
  });

  it("supports mc_quests(format=json) with legacy text fallback and mc_private_quests over AimMcpDataSource", async () => {
    const sampleJson = JSON.stringify({
      teamId: "team-live",
      teamName: "Solo",
      privateChapterId: "9000000000000000001",
      privateChapterTitle: "MineAgent 私人任务",
      nodes: [
        {
          id: "9000000000000000002",
          title: "自动化钻石生产线",
          description: ["连续运行 5 分钟无堵塞"],
          chapter: "MineAgent 私人任务",
          chapterId: "9000000000000000001",
          isPrivate: true,
          key: "diamond_line",
          completed: false,
          unlocked: true,
          dependencyMode: "any",
          dependencies: ["7382910485719283745"],
          tasks: [
            {
              id: "9000000000000000003",
              type: "checkmark",
              progress: 0,
              maxProgress: 1,
              completed: false,
            },
          ],
        },
      ],
    });
    const parsedDirect = parseBridgeQuestsJson(sampleJson);
    assert.equal(parsedDirect?.nodes[0]?.id, "9000000000000000002");
    assert.equal(parsedDirect?.nodes[0]?.dependencyMode, "any");
    assert.equal(parsedDirect?.nodes[0]?.tasks?.[0]?.type, "checkmark");

    const source = new AimMcpDataSource({
      bridgeMode: "bridge",
      url: "http://127.0.0.1:38121/mcp",
      token: "test-token",
      instancePath: "C:/MC/TestPack",
      fetchFn: makeBridgeJsonRpcMockFetch({
        tools: [
          { name: "mc_status", description: "", inputSchema: { type: "object" } },
          { name: "mc_knowledge", description: "", inputSchema: { type: "object" } },
          { name: "mc_quests", description: "", inputSchema: { type: "object" } },
          { name: "mc_private_quests", description: "", inputSchema: { type: "object" } },
        ],
        onCallTool: (name, args) => {
          if (name === "mc_quests" && args.format === "json") {
            return { text: sampleJson };
          }
          if (name === "mc_private_quests") {
            return {
              text: JSON.stringify({
                action: args.action,
                teamId: "team-live",
                teamName: "Solo",
                chapterId: "9000000000000000001",
                chapterTitle: "MineAgent 私人任务",
                quests: JSON.parse(sampleJson).nodes,
              }),
            };
          }
          return { isError: true, text: `unexpected call: ${name}` };
        },
      }),
    });

    const profile = await source.getProfile();
    assert.ok(profile.data.capabilities.includes("quests.progress"));
    assert.ok(profile.data.capabilities.includes("quests.private"));

    const progress = await source.getQuestProgress(profile.sessionId);
    assert.equal(progress.data.privateChapterId, "9000000000000000001");
    assert.equal(progress.data.nodes[0]?.id, "9000000000000000002");

    // Legacy bridge without format=json falls back to text parser.
    const legacySource = new AimMcpDataSource({
      bridgeMode: "bridge",
      url: "http://127.0.0.1:38121/mcp",
      token: "test-token",
      instancePath: "C:/MC/TestPack",
      fetchFn: makeBridgeJsonRpcMockFetch({
        tools: [
          { name: "mc_status", description: "", inputSchema: { type: "object" } },
          { name: "mc_knowledge", description: "", inputSchema: { type: "object" } },
          { name: "mc_quests", description: "", inputSchema: { type: "object" } },
        ],
        onCallTool: (name, args) => {
          if (name === "mc_quests" && args.format === "json") {
            return { isError: true, text: "invalid arguments: unexpected property 'format'" };
          }
          if (name === "mc_quests") {
            return {
              text: "team: Solo (team-live)\n\n== 工业起步  [id=1]  1/1 completed ==\n  [x] 铁锭  id=7382910485719283745  tasks=1\n",
            };
          }
          return { isError: true, text: `unexpected: ${name}` };
        },
      }),
    });
    const legacyProfile = await legacySource.getProfile();
    assert.equal(legacyProfile.data.capabilities.includes("quests.private"), false);
    const legacyProgress = await legacySource.getQuestProgress(legacyProfile.sessionId);
    assert.equal(legacyProgress.data.nodes[0]?.id, "7382910485719283745");

    // Missing mc_private_quests surfaces CAPABILITY_UNAVAILABLE with chat fallback note.
    await assert.rejects(
      () => legacySource.privateQuestAction({ action: "get", sessionId: legacyProfile.sessionId }),
      (err: unknown) => {
        const e = err as { code?: string; message?: string };
        return e.code === "CAPABILITY_UNAVAILABLE" && Boolean(e.message?.includes("chat"));
      }
    );
  });

  it("exposes quest_private_manage over MCP only when enabled and forwards privateOnly filter", async () => {
    const source = new MockDataSource("default");
    const service = new AdvisorService(source, undefined, { enablePrivateQuestTools: true });
    const server = createMcpServer(service);
    const client = new Client({ name: "mineagent-lym13-client", version: "0.2.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const { tools } = await client.listTools();
      assert.equal(tools.some((t) => t.name === "quest_private_manage"), true);

      const upsertRes = await client.callTool({
        name: "quest_private_manage",
        arguments: {
          action: "upsert",
          quests: [
            {
              key: "mcp_diamond",
              title: "获得 64 颗钻石",
              tasks: [{ type: "item", itemId: "minecraft:diamond", count: 64 }],
            },
          ],
        },
      });
      assert.equal(Boolean(upsertRes.isError), false);
      const parsedUpsert = JSON.parse(
        (upsertRes.content as Array<{ text: string }>)[0]!.text
      ) as { data: PrivateQuestManageResult };
      assert.equal(parsedUpsert.data.quests.length, 1);

      const planRes = await client.callTool({
        name: "quest_plan_path",
        arguments: { privateOnly: true },
      });
      assert.equal(Boolean(planRes.isError), false);
      const parsedPlan = JSON.parse(
        (planRes.content as Array<{ text: string }>)[0]!.text
      ) as { data: QuestPlanResult };
      assert.equal(parsedPlan.data.nodes.length, 1);
      assert.equal(parsedPlan.data.appliedFilters.privateOnly, true);
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });
});
