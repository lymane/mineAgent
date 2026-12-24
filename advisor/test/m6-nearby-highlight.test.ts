import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { AdvisorService } from "../src/advisor-service.js";
import { AimMcpDataSource } from "../src/aim-mcp-data-source.js";
import { AdvisorError } from "../src/errors.js";
import { createMcpServer } from "../src/mcp-server.js";
import { MockDataSource } from "../src/mock-data-source.js";

function readM4Json<T>(name: string): T {
  return JSON.parse(readFileSync(new URL(`../../test/fixtures/m4/${name}`, import.meta.url), "utf8")) as T;
}

function readM4Text(name: string): string {
  return readFileSync(new URL(`../../test/fixtures/m4/${name}`, import.meta.url), "utf8");
}

function readM6Json<T>(name: string): T {
  return JSON.parse(readFileSync(new URL(`../../test/fixtures/m6/${name}`, import.meta.url), "utf8")) as T;
}

function makeBridgeFetch(opts: {
  serverName?: string;
  statusJson?: Record<string, unknown>;
  tools: Array<{ name: string }>;
  onScan?: (args: Record<string, unknown>) => unknown;
  onHighlight?: (args: Record<string, unknown>) => unknown;
}): typeof fetch {
  const statusJson = opts.statusJson ?? readM4Json<Record<string, unknown>>("bridge-status-normal.json");
  const knowledge = readM4Json<Record<string, unknown>>("knowledge-full.json");
  const invText = readM4Text("inventory-save-a.txt");

  return async (_input, init) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as {
      id?: number;
      method?: string;
      params?: { name?: string; arguments?: Record<string, unknown> };
    };

    if (body.method === "initialize") {
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: {
            protocolVersion: "2025-06-18",
            serverInfo: { name: opts.serverName ?? "mineagent-bridge", version: "0.2.0" },
          },
        }),
        { status: 200, headers: { "mcp-session-id": "m6-sid" } }
      );
    }
    if (body.method === "notifications/initialized") {
      return new Response("", { status: 202 });
    }
    if (body.method === "tools/list") {
      return new Response(
        JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { tools: opts.tools } }),
        { status: 200 }
      );
    }
    if (body.method === "tools/call") {
      const name = body.params?.name;
      const args = body.params?.arguments ?? {};
      if (name === "mc_status") {
        return new Response(
          JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: JSON.stringify(statusJson) }] } }),
          { status: 200 }
        );
      }
      if (name === "mc_knowledge") {
        return new Response(
          JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: JSON.stringify(knowledge) }] } }),
          { status: 200 }
        );
      }
      if (name === "mc_inventory") {
        return new Response(
          JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: invText }] } }),
          { status: 200 }
        );
      }
      if (name === "mc_scan_nearby") {
        const res = opts.onScan?.(args) ?? readM6Json("scan-nearby-save-a.json");
        return new Response(
          JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: JSON.stringify(res) }] } }),
          { status: 200 }
        );
      }
      if (name === "mc_highlight") {
        const res = opts.onHighlight?.(args) ?? readM6Json("highlight-ok.json");
        return new Response(
          JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: JSON.stringify(res) }] } }),
          { status: 200 }
        );
      }
    }
    return new Response("not found", { status: 404 });
  };
}

async function withMcp(service: AdvisorService, enableClientUiTools: boolean, fn: (client: Client) => Promise<void>) {
  const server = createMcpServer(service, { enableClientUiTools });
  const client = new Client({ name: "m6-test-client", version: "0.3.0" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st), client.connect(ct)]);
  try {
    await fn(client);
  } finally {
    await Promise.all([client.close(), server.close()]);
  }
}

function parseJson(res: Awaited<ReturnType<Client["callTool"]>>): Record<string, unknown> {
  assert.ok("content" in res && Array.isArray(res.content));
  const first = res.content[0];
  assert.ok(first && first.type === "text");
  return JSON.parse(first.text) as Record<string, unknown>;
}

describe("M6.1 & M6.2 nearby container search, deduplication, and continuation draining", () => {
  it("matches Section 7 A2 fixture totals on MockDataSource and separates player, machines, and proxy controllers", async () => {
    const mock = new MockDataSource("default");
    const service = new AdvisorService(mock, undefined, { enableClientUiTools: true });

    const res = await service.storageGetInventory({
      scope: "nearby",
      itemId: "minecraft:iron_ingot",
      includePlayer: true,
    });
    assert.equal(res.data.scope, "nearby");
    assert.equal(res.data.complete, false);
    assert.deepEqual(res.data.items, [{ itemId: "minecraft:iron_ingot", count: 34, displayName: "铁锭" }]);
    assert.equal(res.data.nearby?.sources.length, 3);
    assert.equal(res.data.nearby?.sources[0]?.kind, "double_chest");
    assert.equal(res.data.nearby?.sources[0]?.positions.length, 2);
    assert.equal(res.data.nearby?.sources[0]?.items[0]?.count, 16);
    assert.deepEqual(res.data.nearby?.playerItems, [{ itemId: "minecraft:iron_ingot", count: 5, displayName: "铁锭" }]);
    assert.equal(res.data.nearby?.machineSources[0]?.items[0]?.count, 3);
    assert.equal(res.data.nearby?.proxySources[0]?.exclusionReason, "suspected_proxy_controller");
    assert.deepEqual(res.data.nearby?.coverage.unloadedDirections, ["east"]);
    assert.ok(res.data.omittedScopes.includes("unloaded_chunks"));
    assert.ok(res.data.omittedScopes.includes("machine_slots"));
    assert.ok(res.data.omittedScopes.includes("proxy_controllers"));

    // Filter by non-existent componentsKey returns empty storage items.
    const missComp = await service.storageGetInventory({
      scope: "nearby",
      itemId: "minecraft:iron_ingot",
      componentsKey: "nonexistent-comp",
    });
    assert.deepEqual(missComp.data.items, []);
    assert.equal(missComp.data.nearby?.sources.length, 0);

    // Invalid radius/limit/page arguments fail with INVALID_ARGUMENT.
    for (const bad of [
      { scope: "nearby", radiusXZ: 0 },
      { scope: "nearby", radiusXZ: 33 },
      { scope: "nearby", radiusY: 17 },
      { scope: "nearby", limit: 101 },
      { scope: "nearby", page: -1 },
    ]) {
      await assert.rejects(
        () => service.storageGetInventory(bad),
        (err: unknown) => err instanceof AdvisorError && err.code === "INVALID_ARGUMENT"
      );
    }
  });

  it("drains continuation batches on Bridge mc_scan_nearby, sorts deterministically, and preserves skipped reasons", async () => {
    const seenCursors: Array<string | undefined> = [];
    const source = new AimMcpDataSource({
      bridgeMode: "bridge",
      url: "http://127.0.0.1:38122/mcp",
      token: "tok",
      instancePath: "C:\\nonexistent-m6",
      fetchFn: makeBridgeFetch({
        tools: [
          { name: "mc_status" },
          { name: "mc_knowledge" },
          { name: "mc_inventory" },
          { name: "mc_scan_nearby" },
          { name: "mc_highlight" },
        ],
        onScan: (args) => {
          seenCursors.push(args.cursor as string | undefined);
          if (!args.cursor) return readM6Json("scan-nearby-batch1.json");
          return readM6Json("scan-nearby-batch2.json");
        },
      }),
    });
    const service = new AdvisorService(source, undefined, { enableClientUiTools: true });

    const profile = await service.packGetProfile();
    assert.ok(profile.data.capabilities.includes("storage.nearby"));
    assert.ok(profile.data.capabilities.includes("ui.highlight"));

    const drained = await service.storageGetInventory({
      scope: "nearby",
      itemId: "minecraft:iron_ingot",
      includePlayer: true,
      sessionId: profile.sessionId,
    });
    assert.deepEqual(seenCursors, [undefined, "scan_batch2_token"]);
    assert.equal(drained.data.items.find((i) => i.itemId === "minecraft:iron_ingot")?.count, 34);
    assert.equal(drained.data.nearby?.sources.length, 3);
    // Sorted by distance asc: 1.5 (double chest), 3.8 (2F chest), 4.5 (barrel)
    assert.equal(drained.data.nearby?.sources[0]?.distance, 1.5);
    assert.equal(drained.data.nearby?.sources[1]?.distance, 3.8);
    assert.equal(drained.data.nearby?.sources[2]?.distance, 4.5);
    assert.deepEqual(drained.data.nearby?.coverage.unloadedDirections, ["east"]);
    assert.equal(drained.data.nearby?.coverage.requestedChunks, 66);
    assert.equal(drained.data.nearby?.hasMoreBatches, false);
    assert.equal(drained.data.nearby?.playerItems?.[0]?.count, 5);
  });

  it("blocks nearby scan when world is open to LAN", async () => {
    const lanMock = new MockDataSource("lan-open");
    const svc = new AdvisorService(lanMock);
    await assert.rejects(
      () => svc.storageGetInventory({ scope: "nearby" }),
      (err: unknown) => err instanceof AdvisorError && err.code === "NOT_SINGLEPLAYER"
    );
  });

  it("exposes skippedSources and suspected proxy exclusion from Save A bridge fixture", async () => {
    const source = new AimMcpDataSource({
      bridgeMode: "bridge",
      url: "http://127.0.0.1:38122/mcp",
      token: "tok",
      instancePath: "C:\\nonexistent-m6",
      fetchFn: makeBridgeFetch({
        tools: [
          { name: "mc_status" },
          { name: "mc_knowledge" },
          { name: "mc_inventory" },
          { name: "mc_scan_nearby" },
        ],
      }),
    });
    const svc = new AdvisorService(source);
    const res = await svc.storageGetInventory({ scope: "nearby" });
    assert.equal(res.data.items[0]?.count, 34);
    assert.equal(res.data.nearby?.coverage.skippedSources?.[0]?.skipReason, "locked_container");
    assert.equal(res.data.nearby?.proxySources[0]?.exclusionReason, "suspected_proxy_controller");
  });
});

describe("M6.3 client timed outline highlight (ui_highlight)", () => {
  it("highlights double chest halves with default 15s duration, clears manually, and rejects dimension mismatch", async () => {
    const mock = new MockDataSource("default");
    const svc = new AdvisorService(mock, undefined, { enableClientUiTools: true });

    await withMcp(svc, true, async (client) => {
      const ok = await client.callTool({
        name: "ui_highlight",
        arguments: {
          action: "highlight",
          dimension: "minecraft:overworld",
          positions: [
            { x: 101, y: 64, z: -18 },
            { x: 102, y: 64, z: -18 },
          ],
          label: "最近的双箱",
        },
      });
      assert.equal("isError" in ok && ok.isError, false);
      const data = parseJson(ok).data as { active: boolean; durationSeconds: number; positions: unknown[] };
      assert.equal(data.active, true);
      assert.equal(data.durationSeconds, 15);
      assert.equal(data.positions.length, 2);

      const cleared = await client.callTool({
        name: "ui_highlight",
        arguments: { action: "clear" },
      });
      assert.equal("isError" in cleared && cleared.isError, false);
      const clearedData = parseJson(cleared).data as { active: boolean; clearedCount: number };
      assert.equal(clearedData.active, false);
      assert.equal(clearedData.clearedCount, 2);

      const dimMismatch = await client.callTool({
        name: "ui_highlight",
        arguments: {
          action: "highlight",
          dimension: "minecraft:the_nether",
          positions: [{ x: 1, y: 64, z: 1 }],
        },
      });
      assert.equal("isError" in dimMismatch && dimMismatch.isError, false);
      assert.equal((parseJson(dimMismatch).data as { reason?: string }).reason, "dimension_mismatch");

      // Invalid highlight arguments fail with INVALID_ARGUMENT.
      for (const badArgs of [
        { action: "highlight", dimension: "minecraft:overworld", positions: [] },
        { action: "highlight", dimension: "minecraft:overworld", positions: [{ x: 1.5, y: 64, z: 0 }] },
        { action: "highlight", dimension: "minecraft:overworld", positions: [{ x: 1, y: 64, z: 0 }], durationSeconds: 121 },
        { action: "highlight", dimension: "minecraft:overworld", positions: [{ x: 1, y: 64, z: 0 }], color: "red" },
      ]) {
        const res = await client.callTool({ name: "ui_highlight", arguments: badArgs });
        assert.equal("isError" in res && res.isError, true);
        assert.equal((parseJson(res).error as { code?: string })?.code, "INVALID_ARGUMENT");
      }
    });

    // Disabled UI tool mode blocks ui_highlight with CAPABILITY_UNAVAILABLE.
    const readOnlySvc = new AdvisorService(mock, undefined, { enableClientUiTools: false });
    await withMcp(readOnlySvc, false, async (client) => {
      const denied = await client.callTool({
        name: "ui_highlight",
        arguments: { action: "clear" },
      });
      assert.equal("isError" in denied && denied.isError, true);
      assert.equal((parseJson(denied).error as { code?: string })?.code, "CAPABILITY_UNAVAILABLE");
    });
  });

  it("reports CAPABILITY_UNAVAILABLE on legacy AIM without mc_scan_nearby or mc_highlight", async () => {
    const legacyStatus = readM4Json<Record<string, unknown>>("aim-legacy-status.json");
    const legacyTools = readM4Json<Array<{ name: string }>>("tools-list-legacy-aim.json");
    const source = new AimMcpDataSource({
      bridgeMode: "aim",
      url: "http://127.0.0.1:38121/mcp",
      token: "tok",
      instancePath: "C:\\nonexistent-m6",
      fetchFn: makeBridgeFetch({
        serverName: "agentinminecraft",
        statusJson: legacyStatus,
        tools: legacyTools,
      }),
    });
    const svc = new AdvisorService(source, undefined, { enableClientUiTools: true });

    await assert.rejects(
      () => svc.storageGetInventory({ scope: "nearby" }),
      (err: unknown) => err instanceof AdvisorError && err.code === "CAPABILITY_UNAVAILABLE"
    );
    await assert.rejects(
      () => svc.uiHighlight({ action: "clear" }),
      (err: unknown) => err instanceof AdvisorError && err.code === "CAPABILITY_UNAVAILABLE"
    );
  });
});

describe("M6 review fixes (M6-R1 & M6-R2)", () => {
  it("M6-R1: counts all 101 barrels accurately across pagination, defensive inner paging, and cross-batch dedup", async () => {
    const barrels = Array.from({ length: 101 }, (_, idx) => ({
      sourceId: `barrel:minecraft:overworld:${idx},64,0`,
      category: "storage" as const,
      blockId: "minecraft:barrel",
      blockName: "Barrel",
      kind: "barrel",
      positions: [{ x: idx, y: 64, z: 0 }],
      distance: 1 + idx * 0.1,
      direction: "east",
      items: [{ itemId: "minecraft:iron_ingot", count: 1 }],
      totalSlots: 27,
      occupiedSlots: 1,
    }));
    const bounds = {
      dimension: "minecraft:overworld",
      origin: { x: 0, y: 64, z: 0 },
      minX: -16,
      maxX: 116,
      minY: 56,
      maxY: 72,
      minZ: -16,
      maxZ: 16,
    };
    const makeCov = (requestedChunks: number, scannedCandidates: number) => ({
      requestedChunks,
      loadedChunks: requestedChunks,
      unloadedChunks: 0,
      unloadedDirections: [],
      scannedCandidates,
      skippedCandidates: 0,
      skippedSources: [],
      truncated: false,
      completeWithinScope: true,
      samplingWindow: {
        startedAt: "2026-12-23T06:00:00.000Z",
        completedAt: "2026-12-23T06:00:00.050Z",
      },
      stats: { slices: 7, maxSliceMs: 1.5, totalMs: 50 },
    });

    // Case A: Upstream returns all 101 sources when Advisor asks for limit=256.
    const seenLimits: number[] = [];
    const sourceA = new AimMcpDataSource({
      bridgeMode: "bridge",
      url: "http://127.0.0.1:38122/mcp",
      token: "tok",
      instancePath: "C:\\nonexistent-m6r1",
      fetchFn: makeBridgeFetch({
        tools: [{ name: "mc_status" }, { name: "mc_knowledge" }, { name: "mc_inventory" }, { name: "mc_scan_nearby" }],
        onScan: (args) => {
          const reqPage = Number(args.page ?? 0);
          const reqLimit = Number(args.limit ?? 20);
          seenLimits.push(reqLimit);
          const slice = barrels.slice(reqPage * reqLimit, (reqPage + 1) * reqLimit);
          return {
            items: [{ itemId: "minecraft:iron_ingot", count: 101 }],
            bounds,
            coverage: makeCov(9, 101),
            sources: slice,
            machineSources: [],
            proxySources: [],
            pagination: {
              page: reqPage,
              pageSize: reqLimit,
              totalSources: 101,
              hasMorePages: (reqPage + 1) * reqLimit < 101,
            },
            scanCursor: null,
            hasMoreBatches: false,
            warnings: [],
          };
        },
      }),
    });
    const svcA = new AdvisorService(sourceA);

    const p0 = await svcA.storageGetInventory({ scope: "nearby", itemId: "minecraft:iron_ingot" });
    assert.equal(seenLimits[0], 256);
    assert.equal(p0.data.items[0]?.count, 101);
    assert.equal(p0.data.nearby?.sources.length, 20);
    assert.deepEqual(p0.data.nearby?.pagination, { page: 0, pageSize: 20, totalSources: 101, hasMorePages: true });

    const p1 = await svcA.storageGetInventory({ scope: "nearby", itemId: "minecraft:iron_ingot", page: 1, limit: 20 });
    assert.equal(p1.data.items[0]?.count, 101);
    assert.equal(p1.data.nearby?.sources.length, 20);
    assert.equal(p1.data.nearby?.sources[0]?.sourceId, barrels[20]?.sourceId);
    assert.equal(p1.data.nearby?.pagination.page, 1);
    assert.equal(p1.data.nearby?.pagination.totalSources, 101);
    assert.equal(p1.data.nearby?.pagination.hasMorePages, true);

    const p5 = await svcA.storageGetInventory({ scope: "nearby", itemId: "minecraft:iron_ingot", page: 5, limit: 20 });
    assert.equal(p5.data.items[0]?.count, 101);
    assert.equal(p5.data.nearby?.sources.length, 1);
    assert.equal(p5.data.nearby?.sources[0]?.sourceId, barrels[100]?.sourceId);
    assert.equal(p5.data.nearby?.pagination.hasMorePages, false);

    // Case B: Defensive inner pagination when upstream artificially caps page size at 100.
    const innerPagesSeen: number[] = [];
    const sourceB = new AimMcpDataSource({
      bridgeMode: "bridge",
      url: "http://127.0.0.1:38122/mcp",
      token: "tok",
      instancePath: "C:\\nonexistent-m6r1b",
      fetchFn: makeBridgeFetch({
        tools: [{ name: "mc_status" }, { name: "mc_knowledge" }, { name: "mc_inventory" }, { name: "mc_scan_nearby" }],
        onScan: (args) => {
          const reqPage = Number(args.page ?? 0);
          innerPagesSeen.push(reqPage);
          const cap = 100;
          const slice = barrels.slice(reqPage * cap, (reqPage + 1) * cap);
          return {
            items: [{ itemId: "minecraft:iron_ingot", count: 101 }],
            bounds,
            coverage: makeCov(9, 101),
            sources: slice,
            machineSources: [],
            proxySources: [],
            pagination: {
              page: reqPage,
              pageSize: cap,
              totalSources: 101,
              hasMorePages: (reqPage + 1) * cap < 101,
            },
            scanCursor: null,
            hasMoreBatches: false,
            warnings: [],
          };
        },
      }),
    });
    const svcB = new AdvisorService(sourceB);
    const drainedB = await svcB.storageGetInventory({ scope: "nearby", itemId: "minecraft:iron_ingot" });
    assert.deepEqual(innerPagesSeen, [0, 1]);
    assert.equal(drainedB.data.items[0]?.count, 101);
    assert.equal(drainedB.data.nearby?.sources.length, 20);
    assert.equal(drainedB.data.nearby?.pagination.totalSources, 101);
    // Coverage stats must NOT be double-counted across inner pages.
    assert.equal(drainedB.data.nearby?.coverage.requestedChunks, 9);
    assert.equal(drainedB.data.nearby?.coverage.scannedCandidates, 101);

    // Case C: Cross-batch duplicate double chest sourceId is deduplicated.
    const dupChest = {
      sourceId: "double_chest:minecraft:overworld:10,64,0|11,64,0",
      category: "storage" as const,
      blockId: "minecraft:chest",
      kind: "double_chest",
      positions: [
        { x: 10, y: 64, z: 0 },
        { x: 11, y: 64, z: 0 },
      ],
      distance: 10,
      direction: "east",
      items: [{ itemId: "minecraft:iron_ingot", count: 16 }],
    };
    const sourceC = new AimMcpDataSource({
      bridgeMode: "bridge",
      url: "http://127.0.0.1:38122/mcp",
      token: "tok",
      instancePath: "C:\\nonexistent-m6r1c",
      fetchFn: makeBridgeFetch({
        tools: [{ name: "mc_status" }, { name: "mc_knowledge" }, { name: "mc_inventory" }, { name: "mc_scan_nearby" }],
        onScan: (args) => {
          if (!args.cursor) {
            return {
              items: [{ itemId: "minecraft:iron_ingot", count: 16 }],
              bounds,
              coverage: makeCov(4, 2),
              sources: [dupChest],
              machineSources: [],
              proxySources: [],
              pagination: { page: 0, pageSize: 256, totalSources: 1, hasMorePages: false },
              scanCursor: "next_batch",
              hasMoreBatches: true,
              warnings: [],
            };
          }
          return {
            items: [{ itemId: "minecraft:iron_ingot", count: 23 }],
            bounds,
            coverage: makeCov(2, 2),
            sources: [dupChest, barrels[0]],
            machineSources: [],
            proxySources: [],
            pagination: { page: 0, pageSize: 256, totalSources: 2, hasMorePages: false },
            scanCursor: null,
            hasMoreBatches: false,
            warnings: [],
          };
        },
      }),
    });
    const svcC = new AdvisorService(sourceC);
    const drainedC = await svcC.storageGetInventory({ scope: "nearby", itemId: "minecraft:iron_ingot" });
    assert.equal(drainedC.data.items[0]?.count, 17);
    assert.equal(drainedC.data.nearby?.pagination.totalSources, 2);

    // M6-R1a: Explicit cursor pagination uses upstream whole-batch items even on the final page (hasMorePages=false).
    const cursorsSeen: string[] = [];
    const sourceR1a = new AimMcpDataSource({
      bridgeMode: "bridge",
      url: "http://127.0.0.1:38122/mcp",
      token: "tok",
      instancePath: "C:\\nonexistent-m6r1a",
      fetchFn: makeBridgeFetch({
        tools: [{ name: "mc_status" }, { name: "mc_knowledge" }, { name: "mc_inventory" }, { name: "mc_scan_nearby" }],
        onScan: (args) => {
          cursorsSeen.push(String(args.cursor ?? ""));
          const reqPage = Number(args.page ?? 0);
          const reqLimit = Number(args.limit ?? 20);
          const slice = barrels.slice(reqPage * reqLimit, (reqPage + 1) * reqLimit);
          return {
            items: [{ itemId: "minecraft:iron_ingot", count: 101 }],
            bounds,
            coverage: makeCov(9, 101),
            sources: slice,
            machineSources: [],
            proxySources: [],
            pagination: {
              page: reqPage,
              pageSize: reqLimit,
              totalSources: 101,
              hasMorePages: (reqPage + 1) * reqLimit < 101,
            },
            scanCursor: null,
            hasMoreBatches: false,
            warnings: [],
          };
        },
      }),
    });
    const svcR1a = new AdvisorService(sourceR1a);
    const curCases = [
      { cursor: "cur_p0", page: 0, expectedLen: 20, expectedMore: true },
      { cursor: "cur_p2", page: 2, expectedLen: 20, expectedMore: true },
      { cursor: "cur_p5", page: 5, expectedLen: 1, expectedMore: false },
    ];
    for (const c of curCases) {
      const res = await svcR1a.storageGetInventory({
        scope: "nearby",
        itemId: "minecraft:iron_ingot",
        cursor: c.cursor,
        page: c.page,
        limit: 20,
      });
      assert.equal(res.data.items[0]?.count, 101);
      assert.equal(res.data.nearby?.pagination.totalSources, 101);
      assert.equal(res.data.nearby?.coverage.completeWithinScope, true);
      assert.equal(res.data.nearby?.sources.length, c.expectedLen);
      assert.equal(res.data.nearby?.pagination.hasMorePages, c.expectedMore);
    }
    assert.deepEqual(cursorsSeen, ["cur_p0", "cur_p2", "cur_p5"]);
  });

  it("M6-R2: rejects removed, replaced, and unloaded highlight targets and forwards expectedBlockId", async () => {
    const mock = new MockDataSource("default");
    const mockSvc = new AdvisorService(mock, undefined, { enableClientUiTools: true });

    // Removed (air)
    const removed = await mockSvc.uiHighlight({
      action: "highlight",
      dimension: "minecraft:overworld",
      positions: [{ x: 50, y: 70, z: 50 }],
      expectedBlockId: "minecraft:chest",
    });
    assert.equal(removed.data.ok, false);
    assert.equal(removed.data.active, false);
    assert.equal(removed.data.reason, "block_removed");
    assert.equal(removed.data.invalidPositions?.[0]?.actualBlockId, "minecraft:air");

    // Replaced (expected chest, actual furnace)
    const replaced = await mockSvc.uiHighlight({
      action: "highlight",
      dimension: "minecraft:overworld",
      positions: [{ x: 14, y: 64, z: -8 }],
      expectedBlockId: "minecraft:chest",
    });
    assert.equal(replaced.data.ok, false);
    assert.equal(replaced.data.active, false);
    assert.equal(replaced.data.reason, "block_replaced");
    assert.equal(replaced.data.invalidPositions?.[0]?.actualBlockId, "minecraft:furnace");

    // Unloaded chunk
    const unloaded = await mockSvc.uiHighlight({
      action: "highlight",
      dimension: "minecraft:overworld",
      positions: [{ x: 999, y: 64, z: 999 }],
      expectedBlockId: "minecraft:chest",
    });
    assert.equal(unloaded.data.ok, false);
    assert.equal(unloaded.data.active, false);
    assert.equal(unloaded.data.reason, "chunk_unloaded");

    // Partial double chest (one valid half, one unloaded half)
    const partial = await mockSvc.uiHighlight({
      action: "highlight",
      dimension: "minecraft:overworld",
      positions: [
        { x: 101, y: 64, z: -18 },
        { x: 999, y: 64, z: 999 },
      ],
      expectedBlockId: "minecraft:chest",
    });
    assert.equal(partial.data.ok, true);
    assert.equal(partial.data.active, true);
    assert.equal(partial.data.partial, true);
    assert.equal(partial.data.positions?.length, 1);
    assert.equal(partial.data.invalidPositions?.length, 1);

    // Bridge forwarding & blank expectedBlockId validation
    let forwardedArgs: Record<string, unknown> | null = null;
    const bridgeSrc = new AimMcpDataSource({
      bridgeMode: "bridge",
      url: "http://127.0.0.1:38122/mcp",
      token: "tok",
      instancePath: "C:\\nonexistent-m6r2",
      fetchFn: makeBridgeFetch({
        tools: [{ name: "mc_status" }, { name: "mc_knowledge" }, { name: "mc_highlight" }],
        onHighlight: (args) => {
          forwardedArgs = args;
          return readM6Json("highlight-ok.json");
        },
      }),
    });
    const bridgeSvc = new AdvisorService(bridgeSrc, undefined, { enableClientUiTools: true });
    await withMcp(bridgeSvc, true, async (client) => {
      const ok = await client.callTool({
        name: "ui_highlight",
        arguments: {
          action: "highlight",
          dimension: "minecraft:overworld",
          positions: [{ x: 101, y: 64, z: -18 }],
          expectedBlockId: "minecraft:chest",
        },
      });
      assert.equal("isError" in ok && ok.isError, false);
      assert.equal((forwardedArgs as Record<string, unknown> | null)?.expectedBlockId, "minecraft:chest");

      const bad = await client.callTool({
        name: "ui_highlight",
        arguments: {
          action: "highlight",
          dimension: "minecraft:overworld",
          positions: [{ x: 101, y: 64, z: -18 }],
          expectedBlockId: "   ",
        },
      });
      assert.equal("isError" in bad && bad.isError, true);
      assert.equal((parseJson(bad).error as { code?: string })?.code, "INVALID_ARGUMENT");
    });
  });
});
