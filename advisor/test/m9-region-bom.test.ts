import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { AdvisorService } from "../src/advisor-service.js";
import { AimMcpDataSource } from "../src/aim-mcp-data-source.js";
import type { DataEnvelope, GameDataSource, RecipeQueryInput, RecipeQueryResult } from "../src/contracts.js";
import { AdvisorError } from "../src/errors.js";
import { createMcpServer } from "../src/mcp-server.js";
import { MockDataSource } from "../src/mock-data-source.js";

const tempDirs: string[] = [];

function createTempWorkspaceDir(prefix = "mineagent-m9-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function readM4Json<T>(name: string): T {
  return JSON.parse(
    readFileSync(new URL(`../../test/fixtures/m4/${name}`, import.meta.url), "utf8")
  ) as T;
}

function readM8Json<T>(name: string): T {
  return JSON.parse(
    readFileSync(new URL(`../../test/fixtures/m8/${name}`, import.meta.url), "utf8")
  ) as T;
}

function readM9Json<T>(name: string): T {
  return JSON.parse(
    readFileSync(new URL(`../../test/fixtures/m9/${name}`, import.meta.url), "utf8")
  ) as T;
}

interface BridgeFetchOptions {
  serverName?: string;
  statusJson?: Record<string, unknown>;
  knowledgeJson?: Record<string, unknown>;
  tools: Array<{ name: string }>;
  inventoryText?: string;
  recipeText?: string;
  onStatus?: () => Record<string, unknown>;
  onScanRegion?: (args: Record<string, unknown>) => { isError?: boolean; payload: unknown };
  onRecipe?: (args: Record<string, unknown>) => string;
}

function makeM9BridgeFetch(opts: BridgeFetchOptions): typeof fetch {
  const defaultStatus =
    opts.statusJson ?? readM4Json<Record<string, unknown>>("bridge-status-normal.json");
  const knowledgeJson =
    opts.knowledgeJson ?? readM4Json<Record<string, unknown>>("knowledge-full.json");
  const defaultInv =
    opts.inventoryText ??
    [
      "player=PlayerA selected=0",
      'slot0: minecraft:iron_ingot x5 ("铁锭")',
      'slot1: minecraft:chest x8 ("箱子")',
    ].join("\n");
  const defaultRecipe =
    opts.recipeText ??
    [
      "== produced by minecraft:hopper ==",
      "minecraft:hopper  -> 1x minecraft:hopper  <- 5x minecraft:iron_ingot + 1x minecraft:chest",
      "",
    ].join("\n");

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
            serverInfo: {
              name: opts.serverName ?? "mineagent-bridge",
              version: "0.4.0",
            },
          },
        }),
        { status: 200, headers: { "mcp-session-id": "m9-sid" } }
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
        const status = opts.onStatus ? opts.onStatus() : defaultStatus;
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: { content: [{ type: "text", text: JSON.stringify(status) }] },
          }),
          { status: 200 }
        );
      }
      if (name === "mc_knowledge") {
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: { content: [{ type: "text", text: JSON.stringify(knowledgeJson) }] },
          }),
          { status: 200 }
        );
      }
      if (name === "mc_inventory") {
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: { content: [{ type: "text", text: defaultInv }] },
          }),
          { status: 200 }
        );
      }
      if (name === "mc_recipe") {
        const text = opts.onRecipe ? opts.onRecipe(args) : defaultRecipe;
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: { content: [{ type: "text", text }] },
          }),
          { status: 200 }
        );
      }
      if (name === "mc_scan_region") {
        const out = opts.onScanRegion?.(args) ?? { payload: readM8Json("scan-region-1f.json") };
        const text =
          typeof out.payload === "string" ? out.payload : JSON.stringify(out.payload);
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              ...(out.isError ? { isError: true } : {}),
              content: [{ type: "text", text }],
            },
          }),
          { status: 200 }
        );
      }
    }
    return new Response("not found", { status: 404 });
  };
}

async function withMcp(
  service: AdvisorService,
  enableClientUiTools: boolean,
  fn: (client: Client) => Promise<void>
): Promise<void> {
  const server = createMcpServer(service, { enableClientUiTools });
  const client = new Client({ name: "m9-test-client", version: "0.4.0" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st), client.connect(ct)]);
  try {
    await fn(client);
  } finally {
    await Promise.all([client.close(), server.close()]);
  }
}

function parseToolJson(res: Awaited<ReturnType<Client["callTool"]>>): Record<string, unknown> {
  assert.ok("content" in res && Array.isArray(res.content));
  const first = res.content[0];
  assert.ok(first && first.type === "text");
  return JSON.parse(first.text) as Record<string, unknown>;
}

function isToolError(res: Awaited<ReturnType<Client["callTool"]>>): boolean {
  return "isError" in res && res.isError === true;
}

async function seedM9Regions(service: AdvisorService): Promise<void> {
  await service.regionEdit({
    expectedRevision: 0,
    target: "region",
    action: "create",
    id: "floor-1f",
    name: "一楼仓储区",
    type: "storage",
    dimension: "minecraft:overworld",
    shape: "cuboid",
    cornerA: { x: 96, y: 56, z: -24 },
    cornerB: { x: 112, y: 65, z: -8 },
  });
  await service.regionEdit({
    expectedRevision: 1,
    target: "region",
    action: "create",
    id: "floor-2f",
    name: "二楼机房",
    type: "production",
    dimension: "minecraft:overworld",
    shape: "cuboid",
    cornerA: { x: 96, y: 66, z: -24 },
    cornerB: { x: 112, y: 75, z: -8 },
  });
  await service.regionEdit({
    expectedRevision: 2,
    target: "region",
    action: "create",
    id: "overlap-1f",
    name: "一楼重叠区",
    type: "workspace",
    dimension: "minecraft:overworld",
    shape: "cuboid",
    cornerA: { x: 100, y: 56, z: -20 },
    cornerB: { x: 108, y: 65, z: -14 },
  });
  await service.regionEdit({
    expectedRevision: 3,
    target: "region",
    action: "create",
    id: "empty-complete",
    name: "空完整区",
    type: "custom",
    dimension: "minecraft:overworld",
    shape: "cuboid",
    cornerA: { x: 0, y: 60, z: 0 },
    cornerB: { x: 8, y: 68, z: 8 },
  });
  await service.regionEdit({
    expectedRevision: 4,
    target: "region",
    action: "create",
    id: "unloaded-zone",
    name: "未加载区",
    type: "custom",
    dimension: "minecraft:overworld",
    shape: "cuboid",
    cornerA: { x: 144, y: 60, z: -24 },
    cornerB: { x: 160, y: 68, z: -8 },
  });
  await service.regionEdit({
    expectedRevision: 5,
    target: "region",
    action: "create",
    id: "nether-zone",
    name: "下界区域",
    type: "custom",
    dimension: "minecraft:the_nether",
    shape: "cuboid",
    cornerA: { x: 0, y: 60, z: 0 },
    cornerB: { x: 10, y: 72, z: 10 },
  });
}

function makeBridgeWith1f2f(overrides?: Partial<BridgeFetchOptions>): AimMcpDataSource {
  const f1 = readM8Json<{
    sources: Array<{ sourceId: string; regionIds: string[]; items: Array<{ itemId: string; count: number }> }>;
    machineSources: Array<{ sourceId: string }>;
    proxySources: Array<{ sourceId: string }>;
  }>("scan-region-1f.json");
  const f2 = readM8Json<{
    sources: Array<{ sourceId: string; regionIds: string[]; items: Array<{ itemId: string; count: number }> }>;
    machineSources: Array<{ sourceId: string }>;
    proxySources: Array<{ sourceId: string }>;
  }>("scan-region-2f.json");

  return new AimMcpDataSource({
    bridgeMode: "bridge",
    url: "http://127.0.0.1:38122/mcp",
    token: "tok",
    instancePath: "C:\\nonexistent-m9-b2b3",
    fetchFn: makeM9BridgeFetch({
      tools: [
        { name: "mc_status" },
        { name: "mc_knowledge" },
        { name: "mc_inventory" },
        { name: "mc_recipe" },
        { name: "mc_scan_region" },
      ],
      onScanRegion: (args) => {
        const reqRegions = (args.regions as Array<{ id: string }>).map((r) => r.id);
        const sharedIds = new Set([
          "double_chest:minecraft:overworld:101,64,-18|102,64,-18",
          "hopper:minecraft:overworld:103,64,-18",
          "barrel:minecraft:overworld:104,64,-18",
        ]);

        const sources: Array<Record<string, unknown>> = [];
        const machineSources: Array<Record<string, unknown>> = [];
        const proxySources: Array<Record<string, unknown>> = [];

        const has1f = reqRegions.includes("floor-1f");
        const hasOverlap = reqRegions.includes("overlap-1f");
        const has2f = reqRegions.includes("floor-2f");

        if (has1f || hasOverlap) {
          for (const s of f1.sources) {
            const rids: string[] = [];
            if (has1f) rids.push("floor-1f");
            if (hasOverlap && sharedIds.has(s.sourceId)) rids.push("overlap-1f");
            if (rids.length > 0) sources.push({ ...s, regionIds: rids });
          }
          if (has1f) proxySources.push(...f1.proxySources);
        }
        if (has2f) {
          sources.push(...f2.sources);
          machineSources.push(...f2.machineSources);
        }

        const itemAgg = new Map<string, { itemId: string; count: number; displayName?: string }>();
        for (const s of sources) {
          for (const it of s.items as Array<{ itemId: string; count: number; displayName?: string }>) {
            const prev = itemAgg.get(it.itemId);
            if (prev) prev.count += it.count;
            else itemAgg.set(it.itemId, { ...it });
          }
        }

        return {
          payload: {
            regionsRevision: args.regionsRevision,
            dimension: "minecraft:overworld",
            coverage: {
              requestedChunks: 2,
              loadedChunks: 2,
              unloadedChunks: 0,
              unloadedDirections: [],
              scannedCandidates: sources.length + machineSources.length + proxySources.length,
              skippedCandidates: 0,
              skippedSources: [],
              unverifiedSources: 0,
              ordinaryBlocksNote:
                "Chunk block-entity scan covers block entities only; ordinary blocks without block entities require point inspection via world_inspect_block.",
              truncated: false,
              completeWithinScope: true,
              samplingWindow: {
                startedAt: "2026-12-24T02:05:00.000Z",
                completedAt: "2026-12-24T02:05:00.030Z",
              },
              stats: { slices: 1, maxSliceMs: 0.9, totalMs: 0.9 },
            },
            items: [...itemAgg.values()],
            sources,
            machineSources,
            proxySources,
            pagination: {
              page: 0,
              pageSize: 256,
              totalSources: sources.length,
              hasMorePages: false,
            },
            scanCursor: null,
            hasMoreBatches: false,
          },
        };
      },
      ...overrides,
    }),
  });
}

describe("M9.1 Shared Inventory Selection & Deduplication", () => {
  it("keeps player_inventory as default for storage_get_inventory and bom_calculate", async () => {
    const workspaceDir = createTempWorkspaceDir();
    const mock = new MockDataSource("default");
    const service = new AdvisorService(mock, undefined, { workspaceDir });

    const inv = await service.storageGetInventory();
    assert.equal(inv.data.scope, "player_inventory");
    assert.equal(inv.data.items.find((i) => i.itemId === "minecraft:iron_ingot")?.count, 5);
    assert.equal(inv.data.items.find((i) => i.itemId === "minecraft:chest")?.count, 8);
    assert.equal(inv.data.regions, undefined);

    const bom = await service.bomCalculate({
      targetItemId: "minecraft:hopper",
      quantity: 8,
    });
    assert.equal(bom.data.inventoryScope, "player_inventory");
    const ironLine = bom.data.bom.materials.find((m) => m.itemKey === "minecraft:iron_ingot");
    const chestLine = bom.data.bom.materials.find((m) => m.itemKey === "minecraft:chest");
    assert.equal(ironLine?.fromInventory, 5);
    assert.equal(ironLine?.netDeficit, 35);
    assert.equal(chestLine?.fromInventory, 8);
    assert.equal(chestLine?.netDeficit, 0);
  });

  it("rejects regionIds when scope !== regions and includePlayer: false on player_inventory", async () => {
    const workspaceDir = createTempWorkspaceDir();
    const mock = new MockDataSource("default");
    const service = new AdvisorService(mock, undefined, { workspaceDir });
    await seedM9Regions(service);

    // regionIds on non-regions scopes -> INVALID_ARGUMENT
    for (const scope of [undefined, "player_inventory", "nearby", "ae2_network"] as const) {
      await assert.rejects(
        () => service.storageGetInventory({ scope, regionIds: ["floor-1f"] }),
        (err: unknown) => err instanceof AdvisorError && err.code === "INVALID_ARGUMENT"
      );
      await assert.rejects(
        () =>
          service.bomCalculate({
            targetItemId: "minecraft:hopper",
            quantity: 1,
            inventoryScope: scope,
            regionIds: ["floor-1f"],
          }),
        (err: unknown) => err instanceof AdvisorError && err.code === "INVALID_ARGUMENT"
      );
    }

    // includePlayer: false on player_inventory (or omitted scope) -> INVALID_ARGUMENT
    for (const scope of [undefined, "player_inventory"] as const) {
      await assert.rejects(
        () => service.storageGetInventory({ scope, includePlayer: false }),
        (err: unknown) => err instanceof AdvisorError && err.code === "INVALID_ARGUMENT"
      );
      await assert.rejects(
        () =>
          service.bomCalculate({
            targetItemId: "minecraft:hopper",
            quantity: 1,
            inventoryScope: scope,
            includePlayer: false,
          }),
        (err: unknown) => err instanceof AdvisorError && err.code === "INVALID_ARGUMENT"
      );
    }

    // scope="regions" requires non-empty regionIds -> INVALID_ARGUMENT
    for (const badRegionIds of [undefined, []] as Array<string[] | undefined>) {
      await assert.rejects(
        () => service.storageGetInventory({ scope: "regions", regionIds: badRegionIds }),
        (err: unknown) => err instanceof AdvisorError && err.code === "INVALID_ARGUMENT"
      );
      await assert.rejects(
        () =>
          service.bomCalculate({
            targetItemId: "minecraft:hopper",
            quantity: 1,
            inventoryScope: "regions",
            regionIds: badRegionIds,
          }),
        (err: unknown) => err instanceof AdvisorError && err.code === "INVALID_ARGUMENT"
      );
    }

    // Unknown or cross-dimension regionIds -> NOT_FOUND / INVALID_ARGUMENT
    await assert.rejects(
      () => service.storageGetInventory({ scope: "regions", regionIds: ["missing-region"] }),
      (err: unknown) => err instanceof AdvisorError && err.code === "NOT_FOUND"
    );
    await assert.rejects(
      () =>
        service.storageGetInventory({
          scope: "regions",
          regionIds: ["floor-1f", "nether-zone"],
        }),
      (err: unknown) =>
        err instanceof AdvisorError &&
        err.code === "INVALID_ARGUMENT" &&
        err.details?.reason === "cross_dimension_regions"
    );
  });

  it("deduplicates containers across 1F / 1F+overlap / 1F+2F, adds playerItems once, and excludes machine/proxy/worn equipment", async () => {
    const workspaceDir = createTempWorkspaceDir();
    const mock = new MockDataSource("default");
    const service = new AdvisorService(mock, undefined, { workspaceDir });
    await seedM9Regions(service);

    // 1F alone: double chest (16) + barrel (7) = 23; proxy controller (34) excluded; playerItems omitted
    const inv1f = await service.storageGetInventory({
      scope: "regions",
      regionIds: ["floor-1f"],
    });
    assert.equal(inv1f.data.scope, "regions");
    assert.equal(inv1f.data.items.find((i) => i.itemId === "minecraft:iron_ingot")?.count, 23);
    assert.equal(inv1f.data.regions?.playerItems, undefined);
    assert.equal(inv1f.data.regions?.proxySources.length, 1);
    assert.equal(
      inv1f.data.regions?.proxySources[0]?.exclusionReason,
      "suspected_proxy_controller"
    );
    assert.ok(inv1f.data.omittedScopes.includes("machine_slots"));
    assert.ok(inv1f.data.omittedScopes.includes("proxy_controllers"));
    assert.ok(inv1f.data.omittedScopes.includes("worn_equipment"));
    assert.ok(
      inv1f.data.omittedScopeReasons?.some(
        (r) => r.scope === "machine_slots" && r.reason.toLowerCase().includes("machine")
      )
    );
    assert.ok(
      inv1f.data.omittedScopeReasons?.some(
        (r) => r.scope === "proxy_controllers" && r.reason.toLowerCase().includes("proxy")
      )
    );
    assert.ok(
      inv1f.data.omittedScopeReasons?.some(
        (r) => r.scope === "worn_equipment" && r.reason.toLowerCase().includes("armor")
      )
    );

    // 1F + overlap: still 23 (no double-counting of double chest or barrel)
    const inv1fOverlap = await service.storageGetInventory({
      scope: "regions",
      regionIds: ["floor-1f", "overlap-1f"],
    });
    assert.equal(
      inv1fOverlap.data.items.find((i) => i.itemId === "minecraft:iron_ingot")?.count,
      23
    );
    const sharedBarrel = inv1fOverlap.data.regions?.sources.find((s) => s.kind === "barrel");
    assert.deepEqual(sharedBarrel?.regionIds?.sort(), ["floor-1f", "overlap-1f"]);

    // 1F + 2F: 23 + 11 = 34; furnace (3) excluded into machineSources
    const inv1f2f = await service.storageGetInventory({
      scope: "regions",
      regionIds: ["floor-1f", "floor-2f"],
    });
    assert.equal(inv1f2f.data.items.find((i) => i.itemId === "minecraft:iron_ingot")?.count, 34);
    assert.equal(inv1f2f.data.regions?.playerItems, undefined);
    const furnace = inv1f2f.data.regions?.machineSources.find((m) => m.kind === "furnace");
    assert.ok(furnace);
    assert.equal(furnace.items.find((i) => i.itemId === "minecraft:iron_ingot")?.count, 3);

    // includePlayer: true keeps storage items at 34 and returns playerItems once (5 iron_ingot, 8 chest)
    const invWithPlayer = await service.storageGetInventory({
      scope: "regions",
      regionIds: ["floor-1f", "floor-2f"],
      includePlayer: true,
    });
    assert.equal(
      invWithPlayer.data.items.find((i) => i.itemId === "minecraft:iron_ingot")?.count,
      34
    );
    assert.equal(
      invWithPlayer.data.regions?.playerItems?.find((i) => i.itemId === "minecraft:iron_ingot")
        ?.count,
      5
    );
    assert.equal(
      invWithPlayer.data.regions?.playerItems?.find((i) => i.itemId === "minecraft:chest")?.count,
      8
    );
  });

  it("AimMcpDataSource.getInventory('regions'): drains multi-batch scans, preserves explicit-cursor full-batch items/totalSources, and rejects legacy Bridge", async () => {
    const workspaceDir = createTempWorkspaceDir();
    const f1 = readM8Json<{
      sources: Array<{ sourceId: string; regionIds: string[]; items: Array<{ itemId: string; count: number }> }>;
      proxySources: Array<{ sourceId: string }>;
    }>("scan-region-1f.json");
    const f2 = readM8Json<{
      sources: Array<{ sourceId: string; regionIds: string[]; items: Array<{ itemId: string; count: number }> }>;
      machineSources: Array<{ sourceId: string }>;
    }>("scan-region-2f.json");

    // 1. Multi-batch draining + inner pagination + cross-batch dedup
    const seenCursors: Array<string | undefined> = [];
    const multiBatchBridge = new AimMcpDataSource({
      bridgeMode: "bridge",
      url: "http://127.0.0.1:38122/mcp",
      token: "tok",
      instancePath: "C:\\nonexistent-m9-drain",
      fetchFn: makeM9BridgeFetch({
        tools: [
          { name: "mc_status" },
          { name: "mc_knowledge" },
          { name: "mc_inventory" },
          { name: "mc_scan_region" },
        ],
        onScanRegion: (args) => {
          const cursor = args.cursor as string | undefined;
          const page = Number(args.page ?? 0);
          seenCursors.push(cursor);
          if (!cursor && page === 0) {
            return {
              payload: {
                regionsRevision: args.regionsRevision,
                dimension: "minecraft:overworld",
                coverage: {
                  requestedChunks: 1,
                  loadedChunks: 1,
                  unloadedChunks: 0,
                  unloadedDirections: [],
                  scannedCandidates: 2,
                  skippedCandidates: 0,
                  unverifiedSources: 0,
                  ordinaryBlocksNote: "Chunk block-entity scan covers block entities only.",
                  truncated: true,
                  completeWithinScope: false,
                  samplingWindow: {
                    startedAt: "2026-12-24T02:00:00.000Z",
                    completedAt: "2026-12-24T02:00:00.010Z",
                  },
                  stats: { slices: 1, maxSliceMs: 0.5, totalMs: 0.5 },
                },
                items: [{ itemId: "minecraft:iron_ingot", count: 23 }],
                sources: [f1.sources[0]], // double chest 16
                machineSources: [],
                proxySources: f1.proxySources,
                pagination: { page: 0, pageSize: 1, totalSources: 2, hasMorePages: true },
                scanCursor: "batch_2_cur",
                hasMoreBatches: true,
              },
            };
          }
          if (!cursor && page === 1) {
            return {
              payload: {
                regionsRevision: args.regionsRevision,
                dimension: "minecraft:overworld",
                coverage: {
                  requestedChunks: 1,
                  loadedChunks: 1,
                  unloadedChunks: 0,
                  unloadedDirections: [],
                  scannedCandidates: 2,
                  skippedCandidates: 0,
                  unverifiedSources: 0,
                  ordinaryBlocksNote: "Chunk block-entity scan covers block entities only.",
                  truncated: true,
                  completeWithinScope: false,
                  samplingWindow: {
                    startedAt: "2026-12-24T02:00:00.010Z",
                    completedAt: "2026-12-24T02:00:00.015Z",
                  },
                  stats: { slices: 1, maxSliceMs: 0.5, totalMs: 0.5 },
                },
                items: [{ itemId: "minecraft:iron_ingot", count: 23 }],
                sources: [f1.sources[1]], // barrel 7
                machineSources: [],
                proxySources: [],
                pagination: { page: 1, pageSize: 1, totalSources: 2, hasMorePages: false },
                scanCursor: "batch_2_cur",
                hasMoreBatches: true,
              },
            };
          }
          // Batch 2 repeats barrel (deduped) + adds 2F chest (11)
          return {
            payload: {
              regionsRevision: args.regionsRevision,
              dimension: "minecraft:overworld",
              coverage: {
                requestedChunks: 1,
                loadedChunks: 1,
                unloadedChunks: 0,
                unloadedDirections: [],
                scannedCandidates: 2,
                skippedCandidates: 0,
                unverifiedSources: 0,
                ordinaryBlocksNote: "Chunk block-entity scan covers block entities only.",
                truncated: false,
                completeWithinScope: true,
                samplingWindow: {
                  startedAt: "2026-12-24T02:00:00.020Z",
                  completedAt: "2026-12-24T02:00:00.030Z",
                },
                stats: { slices: 1, maxSliceMs: 0.6, totalMs: 0.6 },
              },
              items: [{ itemId: "minecraft:iron_ingot", count: 18 }],
              sources: [f1.sources[1], f2.sources[0]],
              machineSources: f2.machineSources,
              proxySources: [],
              pagination: { page: 0, pageSize: 256, totalSources: 2, hasMorePages: false },
              scanCursor: null,
              hasMoreBatches: false,
            },
          };
        },
      }),
    });

    const drainSvc = new AdvisorService(multiBatchBridge, undefined, { workspaceDir });
    await seedM9Regions(drainSvc);

    const drained = await drainSvc.storageGetInventory({
      scope: "regions",
      regionIds: ["floor-1f", "floor-2f"],
      includePlayer: true,
    });
    assert.deepEqual(seenCursors, [undefined, undefined, "batch_2_cur"]);
    // 16 + 7 + 11 = 34 (barrel repeated in batch 2 was deduplicated)
    assert.equal(drained.data.items.find((i) => i.itemId === "minecraft:iron_ingot")?.count, 34);
    assert.equal(drained.data.regions?.sources.length, 3);
    assert.equal(drained.data.regions?.pagination.totalSources, 3);
    // Coverage counted once per batch (batch 1 inner pages not double-counted): 1 + 1 = 2 chunks
    assert.equal(drained.data.regions?.coverage.requestedChunks, 2);
    assert.equal(drained.data.regions?.coverage.loadedChunks, 2);
    assert.equal(drained.data.regions?.hasMoreBatches, false);
    assert.equal(
      drained.data.regions?.playerItems?.find((i) => i.itemId === "minecraft:iron_ingot")?.count,
      5
    );

    // 2. Explicit cursor parity (M6-R1a): preserves full-batch items & totalSources on final slice
    const explicitCursorBridge = new AimMcpDataSource({
      bridgeMode: "bridge",
      url: "http://127.0.0.1:38122/mcp",
      token: "tok",
      instancePath: "C:\\nonexistent-m9-cursor",
      fetchFn: makeM9BridgeFetch({
        tools: [
          { name: "mc_status" },
          { name: "mc_knowledge" },
          { name: "mc_inventory" },
          { name: "mc_scan_region" },
        ],
        onScanRegion: (args) => {
          assert.equal(args.cursor, "explicit_cur_1");
          assert.equal(args.page, 2);
          assert.equal(args.limit, 1);
          return {
            payload: {
              regionsRevision: args.regionsRevision,
              dimension: "minecraft:overworld",
              coverage: {
                requestedChunks: 2,
                loadedChunks: 2,
                unloadedChunks: 0,
                unloadedDirections: [],
                scannedCandidates: 3,
                skippedCandidates: 0,
                unverifiedSources: 0,
                ordinaryBlocksNote: "Chunk block-entity scan covers block entities only.",
                truncated: false,
                completeWithinScope: true,
                samplingWindow: {
                  startedAt: "2026-12-24T02:00:00.000Z",
                  completedAt: "2026-12-24T02:00:00.020Z",
                },
              },
              items: [{ itemId: "minecraft:iron_ingot", count: 34 }],
              sources: [f2.sources[0]], // only final slice (11 ingots)
              machineSources: [],
              proxySources: [],
              pagination: { page: 2, pageSize: 1, totalSources: 3, hasMorePages: false },
              scanCursor: null,
              hasMoreBatches: false,
            },
          };
        },
      }),
    });
    const cursorSvc = new AdvisorService(explicitCursorBridge, undefined, {
      workspaceDir: createTempWorkspaceDir(),
    });
    await seedM9Regions(cursorSvc);
    const sliced = await cursorSvc.storageGetInventory({
      scope: "regions",
      regionIds: ["floor-1f", "floor-2f"],
      cursor: "explicit_cur_1",
      page: 2,
      limit: 1,
    });
    assert.equal(sliced.data.regions?.sources.length, 1);
    assert.equal(sliced.data.regions?.pagination.totalSources, 3);
    assert.equal(sliced.data.regions?.pagination.hasMorePages, false);
    assert.equal(sliced.data.items.find((i) => i.itemId === "minecraft:iron_ingot")?.count, 34);

    // 3. Legacy Bridge & legacy AIM fail with CAPABILITY_UNAVAILABLE even when regionIds is omitted
    const legacyCases = [
      {
        label: "legacy v0.3 Bridge",
        bridgeMode: "bridge" as const,
        serverName: "mineagent-bridge",
        statusJson: readM4Json<Record<string, unknown>>("bridge-status-normal.json"),
        tools: readM4Json<Array<{ name: string }>>("tools-list-bridge.json"),
      },
      {
        label: "legacy AIM",
        bridgeMode: "aim" as const,
        serverName: "agentinminecraft",
        statusJson: readM4Json<Record<string, unknown>>("aim-legacy-status.json"),
        tools: readM4Json<Array<{ name: string }>>("tools-list-legacy-aim.json"),
      },
    ];
    for (const tc of legacyCases) {
      const legacySource = new AimMcpDataSource({
        bridgeMode: tc.bridgeMode,
        url: "http://127.0.0.1:38122/mcp",
        token: "tok",
        instancePath: "C:\\nonexistent-m9-legacy",
        fetchFn: makeM9BridgeFetch({
          serverName: tc.serverName,
          statusJson: tc.statusJson,
          tools: tc.tools,
        }),
      });
      const legacySvc = new AdvisorService(legacySource, undefined, { workspaceDir });
      await assert.rejects(
        () => legacySvc.storageGetInventory({ scope: "regions" }),
        (err: unknown) => err instanceof AdvisorError && err.code === "CAPABILITY_UNAVAILABLE",
        `${tc.label}: expected CAPABILITY_UNAVAILABLE for storage_get_inventory`
      );
      await assert.rejects(
        () =>
          legacySvc.bomCalculate({
            targetItemId: "minecraft:hopper",
            quantity: 8,
            inventoryScope: "regions",
          }),
        (err: unknown) => err instanceof AdvisorError && err.code === "CAPABILITY_UNAVAILABLE",
        `${tc.label}: expected CAPABILITY_UNAVAILABLE for bom_calculate`
      );
    }
  });
});

describe("M9.2 BOM Recursive Integration & Single Shared Stock Pool", () => {
  it("B3: computes 8-hopper deficits (17 / 12 / 1) across 1F, 1F+player, 1F+2F+player on Mock and Bridge fixtures", async () => {
    const mockWs = createTempWorkspaceDir();
    const mock = new MockDataSource("default");
    const mockSvc = new AdvisorService(mock, undefined, { workspaceDir: mockWs });
    await seedM9Regions(mockSvc);

    const bridgeWs = createTempWorkspaceDir();
    const bridgeSvc = new AdvisorService(makeBridgeWith1f2f(), undefined, {
      workspaceDir: bridgeWs,
    });
    await seedM9Regions(bridgeSvc);

    for (const [label, svc] of [
      ["MockDataSource", mockSvc],
      ["BridgeFixture", bridgeSvc],
    ] as const) {
      // 1F alone: 23 iron_ingot, 0 chest -> deficit 17 iron_ingot, 8 chest
      const b3_1f = await svc.bomCalculate({
        targetItemId: "minecraft:hopper",
        quantity: 8,
        inventoryScope: "regions",
        regionIds: ["floor-1f"],
      });
      const iron1f = b3_1f.data.bom.materials.find((m) => m.itemKey === "minecraft:iron_ingot");
      const chest1f = b3_1f.data.bom.materials.find((m) => m.itemKey === "minecraft:chest");
      assert.equal(iron1f?.grossRequired, 40, `${label} 1F gross`);
      assert.equal(iron1f?.fromInventory, 23, `${label} 1F fromInventory`);
      assert.equal(iron1f?.netDeficit, 17, `${label} 1F netDeficit`);
      assert.equal(chest1f?.netDeficit, 8, `${label} 1F chest deficit`);
      assert.equal(b3_1f.data.inventoryCoverage?.status, "complete");
      assert.equal(b3_1f.data.uncertainty?.mode, "exact");
      assert.equal(b3_1f.data.uncertainty?.isProvisional, false);

      // 1F + includePlayer: true -> 23 + 5 = 28 iron_ingot, 8 chest -> deficit 12 iron_ingot, 0 chest
      const b3_1f_player = await svc.bomCalculate({
        targetItemId: "minecraft:hopper",
        quantity: 8,
        inventoryScope: "regions",
        regionIds: ["floor-1f"],
        includePlayer: true,
      });
      const iron1fP = b3_1f_player.data.bom.materials.find(
        (m) => m.itemKey === "minecraft:iron_ingot"
      );
      const chest1fP = b3_1f_player.data.bom.materials.find(
        (m) => m.itemKey === "minecraft:chest"
      );
      assert.equal(iron1fP?.fromInventory, 28, `${label} 1F+player fromInventory`);
      assert.equal(iron1fP?.netDeficit, 12, `${label} 1F+player netDeficit`);
      assert.equal(chest1fP?.fromInventory, 8, `${label} 1F+player chest`);
      assert.equal(chest1fP?.netDeficit, 0, `${label} 1F+player chest deficit`);

      // 1F + 2F + includePlayer: true -> 23 + 11 + 5 = 39 iron_ingot -> deficit 1
      const b3_1f2f_player = await svc.bomCalculate({
        targetItemId: "minecraft:hopper",
        quantity: 8,
        inventoryScope: "regions",
        regionIds: ["floor-1f", "floor-2f"],
        includePlayer: true,
      });
      const iron1f2fP = b3_1f2f_player.data.bom.materials.find(
        (m) => m.itemKey === "minecraft:iron_ingot"
      );
      assert.equal(iron1f2fP?.fromInventory, 39, `${label} 1F+2F+player fromInventory`);
      assert.equal(iron1f2fP?.netDeficit, 1, `${label} 1F+2F+player netDeficit`);
      assert.ok(b3_1f2f_player.data.samplingWindow?.startedAt);
      assert.ok(b3_1f2f_player.data.samplingWindow?.completedAt);
    }
  });

  it("shares a single stock pool across competing recursive sub-branches without double-counting", async () => {
    const workspaceDir = createTempWorkspaceDir();
    // Target: pack:dual_assembly -> 1x pack:branch_alpha + 1x pack:branch_beta
    //   pack:branch_alpha -> 2x pack:iron_plate + 4x minecraft:iron_ingot
    //   pack:branch_beta  -> 2x pack:iron_plate + 4x minecraft:iron_ingot
    //   pack:iron_plate   -> 3x minecraft:iron_ingot (produces 4)
    // Player inventory: 3x pack:iron_plate + 5x minecraft:iron_ingot (via Bridge mc_inventory)
    // Region 1F: 23x minecraft:iron_ingot
    // Total shared stock: 3x pack:iron_plate, 28x minecraft:iron_ingot.
    // Branch alpha consumes 2 plates (1 left) + 4 ingots (24 left).
    // Branch beta consumes remaining 1 plate (needs 1 more -> crafts 1 batch of 4 plates using 3 ingots, leaving 3 surplus plates!) + 4 ingots.
    // Total iron_ingot gross = 4 + 3 + 4 = 11, fromInventory = 11, netDeficit = 0!
    // If branch alpha & beta had double-counted stock, total fromInventory would exceed 3 plates or 28 ingots.
    // Test with even tighter ingot budget (1F only = 23 ingots, branch_alpha needs 10 ingots, branch_beta needs 10 ingots, plus 3 plates in player stock -> wait: let's make branch_alpha=15 ingots, branch_beta=15 ingots -> gross 30, shared 23+5=28 -> deficit 2!).
    const competingRecipes = [
      "== produced by pack:dual_assembly ==",
      "pack:dual_assembly  -> 1x pack:dual_assembly  <- 1x pack:branch_alpha + 1x pack:branch_beta",
      "== produced by pack:branch_alpha ==",
      "pack:branch_alpha  -> 1x pack:branch_alpha  <- 2x pack:iron_plate + 12x minecraft:iron_ingot",
      "== produced by pack:branch_beta ==",
      "pack:branch_beta  -> 1x pack:branch_beta  <- 2x pack:iron_plate + 12x minecraft:iron_ingot",
      "== produced by pack:iron_plate ==",
      "pack:iron_plate  -> 4x pack:iron_plate  <- 3x minecraft:iron_ingot",
      "",
    ].join("\n");

    const invWithPlates = [
      "player=PlayerA selected=0",
      'slot0: minecraft:iron_ingot x5 ("铁锭")',
      'slot1: pack:iron_plate x3 ("铁板")',
    ].join("\n");

    const bridge = makeBridgeWith1f2f({
      inventoryText: invWithPlates,
      onRecipe: (args) => {
        const item = String(args.item ?? "");
        if (item === "pack:dual_assembly") {
          return "== produced by pack:dual_assembly ==\npack:dual_assembly  -> 1x pack:dual_assembly  <- 1x pack:branch_alpha + 1x pack:branch_beta\n";
        }
        if (item === "pack:branch_alpha") {
          return "== produced by pack:branch_alpha ==\npack:branch_alpha  -> 1x pack:branch_alpha  <- 2x pack:iron_plate + 12x minecraft:iron_ingot\n";
        }
        if (item === "pack:branch_beta") {
          return "== produced by pack:branch_beta ==\npack:branch_beta  -> 1x pack:branch_beta  <- 2x pack:iron_plate + 12x minecraft:iron_ingot\n";
        }
        if (item === "pack:iron_plate") {
          return "== produced by pack:iron_plate ==\npack:iron_plate  -> 4x pack:iron_plate  <- 3x minecraft:iron_ingot\n";
        }
        return competingRecipes;
      },
    });

    const svc = new AdvisorService(bridge, undefined, { workspaceDir });
    await seedM9Regions(svc);

    const res = await svc.bomCalculate({
      targetItemId: "pack:dual_assembly",
      quantity: 1,
      inventoryScope: "regions",
      regionIds: ["floor-1f"],
      includePlayer: true,
    });

    // Plates: 4 needed across both branches, 3 from player stock (consumed ONCE!), 1 crafted via 1 batch (3 ingots -> 4 plates, 3 surplus)
    const plateStep = res.data.bom.steps.find((s) => s.recipeId === "pack:iron_plate");
    assert.equal(plateStep?.batches, 1);
    assert.equal(res.data.bom.surplus["pack:iron_plate"], 3);

    // Ingots: 12 (alpha) + 3 (1 plate batch) + 12 (beta) = 27? Wait:
    // alpha demands 2 plates (from 3 stock -> 1 left) + 12 ingots (from 28 stock -> 16 left).
    // beta demands 2 plates (1 from remaining stock, 1 missing -> 1 batch = 3 ingots from 16 left -> 13 left) + 12 ingots (from 13 left -> 1 left!).
    // What if each branch demands 15 ingots? Wait: with 12 ingots each, total gross = 27, fromInventory = 27, deficit = 0!
    // Let's also verify with quantity = 2 so total ingot demand exceeds 28:
    // quantity = 2 -> 2*alpha (4 plates + 24 ingots) + 2*beta (4 plates + 24 ingots) = 8 plates + 48 ingots.
    // 3 plates in stock -> 5 plates needed -> 2 batches (6 ingots, 3 surplus plates) -> total 54 ingots gross, 28 fromInventory (23+5), 26 netDeficit!
    const plateLineQ1 = res.data.bom.materials.find((m) => m.itemKey === "pack:iron_plate");
    assert.equal(plateLineQ1?.fromInventory, 3);

    const resQ2 = await svc.bomCalculate({
      targetItemId: "pack:dual_assembly",
      quantity: 2,
      inventoryScope: "regions",
      regionIds: ["floor-1f"],
      includePlayer: true,
    });
    const ingotLineQ2 = resQ2.data.bom.materials.find((m) => m.itemKey === "minecraft:iron_ingot");
    const plateLineQ2 = resQ2.data.bom.materials.find((m) => m.itemKey === "pack:iron_plate");
    assert.equal(plateLineQ2?.fromInventory, 3);
    assert.equal(ingotLineQ2?.grossRequired, 54);
    assert.equal(ingotLineQ2?.fromInventory, 28);
    assert.equal(ingotLineQ2?.netDeficit, 26);
  });
});

describe("M9.3 Uncertainty Expression & B5 Invalidation", () => {
  it("B4: expresses provisional partial coverage when 1F barrel chunk is unloaded or locked, and when partner half is unverified", async () => {
    const workspaceDir = createTempWorkspaceDir();
    const mock = new MockDataSource("default");
    const svc = new AdvisorService(mock, undefined, { workspaceDir });
    await seedM9Regions(svc);

    for (const fault of ["unloaded_chunk", "locked_container"] as const) {
      mock.setRegionScanFaults({ barrelFault: fault });

      // 1F alone: observed 16
      const partial1f = await svc.bomCalculate({
        targetItemId: "minecraft:hopper",
        quantity: 8,
        inventoryScope: "regions",
        regionIds: ["floor-1f"],
      });
      assert.equal(
        partial1f.data.inventory?.find((i) => i.itemId === "minecraft:iron_ingot")?.count,
        16
      );
      assert.equal(partial1f.data.inventoryCoverage?.status, "partial");
      assert.equal(partial1f.data.inventoryCoverage?.completeWithinScope, false);
      assert.equal(partial1f.data.uncertainty?.mode, "provisional_partial");
      assert.equal(partial1f.data.uncertainty?.isProvisional, true);
      assert.ok(partial1f.data.inventoryCoverage?.missingScopeSummary);

      // 1F + includePlayer: true -> observed 21, trial deficit 19 (40 - 21)
      const partial1fPlayer = await svc.bomCalculate({
        targetItemId: "minecraft:hopper",
        quantity: 8,
        inventoryScope: "regions",
        regionIds: ["floor-1f"],
        includePlayer: true,
      });
      assert.equal(
        partial1fPlayer.data.inventory?.find((i) => i.itemId === "minecraft:iron_ingot")?.count,
        21
      );
      const ironLine = partial1fPlayer.data.bom.materials.find(
        (m) => m.itemKey === "minecraft:iron_ingot"
      );
      assert.equal(ironLine?.fromInventory, 21);
      assert.equal(ironLine?.netDeficit, 19);
      assert.equal(partial1fPlayer.data.inventoryCoverage?.status, "partial");
      assert.equal(partial1fPlayer.data.uncertainty?.mode, "provisional_partial");
      assert.equal(partial1fPlayer.data.uncertainty?.isProvisional, true);
      const summary = partial1fPlayer.data.inventoryCoverage?.missingScopeSummary ?? "";
      assert.ok(
        summary.toLowerCase().includes("barrel") ||
          summary.toLowerCase().includes("unloaded") ||
          summary.toLowerCase().includes("locked"),
        `Expected missingScopeSummary to mention barrel/unloaded/locked, got: ${summary}`
      );
    }

    mock.setRegionScanFaults(undefined);

    // Cross-boundary double chest with unloaded partner half -> unverifiedSources > 0 -> partial
    const unverifiedBridge = new AimMcpDataSource({
      bridgeMode: "bridge",
      url: "http://127.0.0.1:38122/mcp",
      token: "tok",
      instancePath: "C:\\nonexistent-m9-unverified",
      fetchFn: makeM9BridgeFetch({
        tools: [
          { name: "mc_status" },
          { name: "mc_knowledge" },
          { name: "mc_inventory" },
          { name: "mc_recipe" },
          { name: "mc_scan_region" },
        ],
        onScanRegion: (args) => ({
          payload: {
            ...readM8Json<Record<string, unknown>>("scan-region-cross-boundary-unverified.json"),
            regionsRevision: args.regionsRevision,
            items: [{ itemId: "minecraft:iron_ingot", count: 8 }],
            sources: [
              {
                sourceId: "double_chest:minecraft:overworld:127,64,-18|128,64,-18",
                category: "storage",
                blockId: "minecraft:chest",
                kind: "double_chest",
                positions: [
                  { x: 127, y: 64, z: -18 },
                  { x: 128, y: 64, z: -18 },
                ],
                distance: 11.4,
                direction: "east",
                items: [{ itemId: "minecraft:iron_ingot", count: 8 }],
                partial: true,
                crossesBoundary: true,
                unverified: true,
                unverifiedReason: "partner_chunk_unloaded",
              },
            ],
          },
        }),
      }),
    });
    const uvSvc = new AdvisorService(unverifiedBridge, undefined, {
      workspaceDir: createTempWorkspaceDir(),
    });
    await seedM9Regions(uvSvc);
    const uvBom = await uvSvc.bomCalculate({
      targetItemId: "minecraft:hopper",
      quantity: 8,
      inventoryScope: "regions",
      regionIds: ["floor-1f"],
    });
    assert.equal(uvBom.data.inventoryCoverage?.status, "partial");
    assert.equal(uvBom.data.inventoryCoverage?.unverifiedSources, 1);
    assert.equal(uvBom.data.uncertainty?.mode, "provisional_partial");
    assert.ok(
      uvBom.data.inventoryCoverage?.missingScopeSummary?.includes("unverified source")
    );
  });

  it("handles total unreadable (unloadedChunks & all-skipped with excluded machines), player-readable+unloaded, and empty-complete regions", async () => {
    const workspaceDir = createTempWorkspaceDir();
    const mock = new MockDataSource("default");
    const svc = new AdvisorService(mock, undefined, { workspaceDir });
    await seedM9Regions(svc);

    // 1. Total Unreadable: loadedChunks === 0, unloadedChunks > 0, !includePlayer
    const unreadable = await svc.bomCalculate({
      targetItemId: "minecraft:hopper",
      quantity: 8,
      inventoryScope: "regions",
      regionIds: ["unloaded-zone"],
    });
    assert.equal(unreadable.data.inventory, null);
    assert.equal(unreadable.data.bom.inventoryKnown, false);
    assert.ok(unreadable.data.bom.materials.length > 0);
    for (const line of unreadable.data.bom.materials) {
      assert.equal(line.netDeficit, null);
    }
    assert.equal(unreadable.data.inventoryCoverage?.status, "unreadable");
    assert.equal(unreadable.data.uncertainty?.mode, "unknown_inventory");
    assert.equal(unreadable.data.uncertainty?.isProvisional, true);

    // 2. Total Unreadable with excluded machineSources & proxySources present and all storage skipped (!includePlayer)
    const allSkippedBridge = new AimMcpDataSource({
      bridgeMode: "bridge",
      url: "http://127.0.0.1:38122/mcp",
      token: "tok",
      instancePath: "C:\\nonexistent-m9-skipped",
      fetchFn: makeM9BridgeFetch({
        tools: [
          { name: "mc_status" },
          { name: "mc_knowledge" },
          { name: "mc_inventory" },
          { name: "mc_recipe" },
          { name: "mc_scan_region" },
        ],
        onScanRegion: (args) => ({
          payload: {
            ...readM9Json<Record<string, unknown>>("scan-region-all-skipped-with-machines.json"),
            regionsRevision: args.regionsRevision,
          },
        }),
      }),
    });
    const skippedSvc = new AdvisorService(allSkippedBridge, undefined, {
      workspaceDir: createTempWorkspaceDir(),
    });
    await seedM9Regions(skippedSvc);
    const skippedBom = await skippedSvc.bomCalculate({
      targetItemId: "minecraft:hopper",
      quantity: 8,
      inventoryScope: "regions",
      regionIds: ["floor-1f"],
    });
    assert.equal(skippedBom.data.inventory, null);
    assert.equal(skippedBom.data.bom.inventoryKnown, false);
    for (const line of skippedBom.data.bom.materials) {
      assert.equal(line.netDeficit, null);
    }
    assert.equal(skippedBom.data.inventoryCoverage?.status, "unreadable");
    assert.equal(skippedBom.data.uncertainty?.mode, "unknown_inventory");

    // 3. Player-readable + Unloaded Region: preserves player stock (provisional_partial, NOT unknown_inventory)
    const playerPlusUnloaded = await svc.bomCalculate({
      targetItemId: "minecraft:hopper",
      quantity: 8,
      inventoryScope: "regions",
      regionIds: ["unloaded-zone"],
      includePlayer: true,
    });
    assert.notEqual(playerPlusUnloaded.data.inventory, null);
    assert.equal(playerPlusUnloaded.data.bom.inventoryKnown, true);
    assert.equal(
      playerPlusUnloaded.data.inventory?.find((i) => i.itemId === "minecraft:iron_ingot")?.count,
      5
    );
    assert.equal(
      playerPlusUnloaded.data.bom.materials.find((m) => m.itemKey === "minecraft:iron_ingot")
        ?.netDeficit,
      35
    );
    assert.equal(playerPlusUnloaded.data.inventoryCoverage?.status, "partial");
    assert.equal(playerPlusUnloaded.data.uncertainty?.mode, "provisional_partial");
    assert.equal(playerPlusUnloaded.data.uncertainty?.isProvisional, true);

    // 4. Player unreadable + Unloaded Region -> falls back to unknown_inventory
    mock.setRegionScanFaults({
      forceAllChunksUnloaded: true,
      playerInventoryUnreadable: true,
    });
    const bothUnreadable = await svc.bomCalculate({
      targetItemId: "minecraft:hopper",
      quantity: 8,
      inventoryScope: "regions",
      regionIds: ["floor-1f"],
      includePlayer: true,
    });
    assert.equal(bothUnreadable.data.inventory, null);
    assert.equal(bothUnreadable.data.bom.inventoryKnown, false);
    assert.equal(bothUnreadable.data.inventoryCoverage?.status, "unreadable");
    assert.equal(bothUnreadable.data.uncertainty?.mode, "unknown_inventory");
    mock.setRegionScanFaults(undefined);

    // 5. Empty Complete Region (Mock & Bridge fixture with empty chest) -> complete, inventory=[], exact netDeficit
    const emptyMock = await svc.bomCalculate({
      targetItemId: "minecraft:hopper",
      quantity: 8,
      inventoryScope: "regions",
      regionIds: ["empty-complete"],
    });
    assert.deepEqual(emptyMock.data.inventory, []);
    assert.equal(emptyMock.data.bom.inventoryKnown, true);
    assert.equal(
      emptyMock.data.bom.materials.find((m) => m.itemKey === "minecraft:iron_ingot")?.netDeficit,
      40
    );
    assert.equal(
      emptyMock.data.bom.materials.find((m) => m.itemKey === "minecraft:chest")?.netDeficit,
      8
    );
    assert.equal(emptyMock.data.inventoryCoverage?.status, "complete");
    assert.equal(emptyMock.data.uncertainty?.mode, "exact");
    assert.equal(emptyMock.data.uncertainty?.isProvisional, false);

    const emptyChestBridge = new AimMcpDataSource({
      bridgeMode: "bridge",
      url: "http://127.0.0.1:38122/mcp",
      token: "tok",
      instancePath: "C:\\nonexistent-m9-empty",
      fetchFn: makeM9BridgeFetch({
        tools: [
          { name: "mc_status" },
          { name: "mc_knowledge" },
          { name: "mc_inventory" },
          { name: "mc_recipe" },
          { name: "mc_scan_region" },
        ],
        onScanRegion: (args) => ({
          payload: {
            ...readM9Json<Record<string, unknown>>("scan-region-empty-complete.json"),
            regionsRevision: args.regionsRevision,
          },
        }),
      }),
    });
    const emptyBridgeSvc = new AdvisorService(emptyChestBridge, undefined, {
      workspaceDir: createTempWorkspaceDir(),
    });
    await seedM9Regions(emptyBridgeSvc);
    const emptyBridgeBom = await emptyBridgeSvc.bomCalculate({
      targetItemId: "minecraft:hopper",
      quantity: 8,
      inventoryScope: "regions",
      regionIds: ["empty-complete"],
    });
    assert.deepEqual(emptyBridgeBom.data.inventory, []);
    assert.equal(emptyBridgeBom.data.bom.inventoryKnown, true);
    assert.equal(emptyBridgeBom.data.inventoryCoverage?.status, "complete");
    assert.equal(emptyBridgeBom.data.uncertainty?.mode, "exact");
  });

  it("reports unresolved intermediate unparsed and cycle recipes with exact itemKey, recipeId, reason, and verificationSteps (preserving partial missingScopeSummary)", async () => {
    const workspaceDir = createTempWorkspaceDir();
    const mock = new MockDataSource("default");
    const svc = new AdvisorService(mock, undefined, { workspaceDir });
    await seedM9Regions(svc);

    // Cycle recipe (pack:cycle_a <-> pack:cycle_b) on MockDataSource
    const cycleRes = await svc.bomCalculate({
      targetItemId: "pack:cycle_a",
      quantity: 1,
      inventoryScope: "regions",
      regionIds: ["floor-1f"],
    });
    assert.equal(cycleRes.data.inventoryCoverage?.status, "complete");
    assert.equal(cycleRes.data.uncertainty?.mode, "unresolved_recipes");
    assert.equal(cycleRes.data.uncertainty?.isProvisional, true);
    const cycleDetail = cycleRes.data.uncertainty?.unresolvedRecipes.find(
      (u) => u.reason === "cycle_external"
    );
    assert.ok(cycleDetail);
    assert.equal(cycleDetail.itemKey, "pack:cycle_a");
    assert.ok(cycleDetail.recipeId.length > 0);
    assert.ok(cycleDetail.verificationSteps.some((s) => s.includes("recipe_lookup")));

    // Unparsed intermediate recipe via Bridge fixture:
    // pack:flux_machine <- 1x pack:flux_core + 4x minecraft:iron_ingot
    // pack:flux_core has incomplete modded recipe (no parsed inputs)
    const unparsedBridge = makeBridgeWith1f2f({
      onRecipe: (args) => {
        const item = String(args.item ?? "");
        if (item === "pack:flux_machine") {
          return "== produced by pack:flux_machine ==\npack:flux_machine  -> 1x pack:flux_machine  <- 1x pack:flux_core + 4x minecraft:iron_ingot\n";
        }
        if (item === "pack:flux_core") {
          return "== produced by pack:flux_core ==\nextendedae:slicing/flux_core  -> 1x pack:flux_core\n";
        }
        return "";
      },
    });
    const unparsedSvc = new AdvisorService(unparsedBridge, undefined, {
      workspaceDir: createTempWorkspaceDir(),
    });
    await seedM9Regions(unparsedSvc);
    const unparsedRes = await unparsedSvc.bomCalculate({
      targetItemId: "pack:flux_machine",
      quantity: 1,
      inventoryScope: "regions",
      regionIds: ["floor-1f"],
    });
    assert.equal(unparsedRes.data.uncertainty?.mode, "unresolved_recipes");
    assert.equal(unparsedRes.data.uncertainty?.isProvisional, true);
    const unparsedDetail = unparsedRes.data.uncertainty?.unresolvedRecipes.find(
      (u) => u.recipeId === "extendedae:slicing/flux_core"
    );
    assert.ok(unparsedDetail);
    assert.equal(unparsedDetail.itemKey, "pack:flux_core");
    assert.equal(unparsedDetail.reason, "unparsed_recipe");
    assert.ok(
      unparsedDetail.verificationSteps.some((s) => s.includes("extendedae:slicing/flux_core"))
    );
    assert.ok(unparsedDetail.verificationSteps.some((s) => s.includes("preferredRecipes")));

    // Combine partial inventory (barrelFault) + unresolved cycle recipe -> preserves BOTH missingScopeSummary and unresolvedRecipes
    mock.setRegionScanFaults({ barrelFault: "unloaded_chunk" });
    const combinedRes = await svc.bomCalculate({
      targetItemId: "pack:cycle_a",
      quantity: 1,
      inventoryScope: "regions",
      regionIds: ["floor-1f"],
    });
    assert.equal(combinedRes.data.inventoryCoverage?.status, "partial");
    assert.ok(combinedRes.data.inventoryCoverage?.missingScopeSummary);
    assert.equal(combinedRes.data.uncertainty?.mode, "provisional_partial");
    assert.equal(combinedRes.data.uncertainty?.isProvisional, true);
    assert.ok((combinedRes.data.uncertainty?.unresolvedRecipes.length ?? 0) >= 1);
  });

  it("B5: invalidates stale dataRevision on /reload, save switch, and region_edit during BOM/scan", async () => {
    const workspaceDir = createTempWorkspaceDir();
    const mock = new MockDataSource("default");
    const svc = new AdvisorService(mock, undefined, { workspaceDir });
    await seedM9Regions(svc);

    const p1 = await svc.packGetProfile();

    // 1. /reload bumps dataRevision -> stale dataRevision in bom_calculate fails with SESSION_EXPIRED
    mock.reloadData();
    await assert.rejects(
      () =>
        svc.bomCalculate({
          targetItemId: "minecraft:hopper",
          quantity: 8,
          sessionId: p1.sessionId,
          dataRevision: p1.dataRevision,
          inventoryScope: "regions",
          regionIds: ["floor-1f"],
        }),
      (err: unknown) => err instanceof AdvisorError && err.code === "SESSION_EXPIRED"
    );

    // Refreshing profile succeeds cleanly
    const p2 = await svc.packGetProfile();
    assert.equal(p2.dataRevision, p1.dataRevision + 1);
    const bomAfterReload = await svc.bomCalculate({
      targetItemId: "minecraft:hopper",
      quantity: 8,
      sessionId: p2.sessionId,
      dataRevision: p2.dataRevision,
      inventoryScope: "regions",
      regionIds: ["floor-1f"],
    });
    assert.equal(bomAfterReload.dataRevision, p2.dataRevision);

    // 2. Save switch invalidates previous sessionId
    mock.switchScenario("same-name-alt-save");
    await assert.rejects(
      () =>
        svc.bomCalculate({
          targetItemId: "minecraft:hopper",
          quantity: 8,
          sessionId: p2.sessionId,
          inventoryScope: "regions",
          regionIds: ["floor-1f"],
        }),
      (err: unknown) => err instanceof AdvisorError && err.code === "SESSION_EXPIRED"
    );

    // 3. region_edit during BOM / scan invalidates stale regionsRevision (CONFLICT) and scan cursors (CONFLICT/SESSION_EXPIRED)
    const mock2 = new MockDataSource("default");
    const ws2 = createTempWorkspaceDir();
    const svc2 = new AdvisorService(mock2, undefined, { workspaceDir: ws2 });
    await seedM9Regions(svc2);

    // Intercept queryRecipes or getInventory mid-flight by wrapping mock2 to perform region_edit during getInventory
    const baseGetInventory = mock2.getInventory.bind(mock2);
    let editMidFlight = true;
    const racingSource: GameDataSource = {
      kind: mock2.kind,
      getProfile: (sid) => mock2.getProfile(sid),
      getPlayerContext: (sid) => mock2.getPlayerContext(sid),
      queryRecipes: (input: RecipeQueryInput): Promise<DataEnvelope<RecipeQueryResult>> =>
        mock2.queryRecipes(input),
      getQuestProgress: (sid) => mock2.getQuestProgress(sid),
      scanRegion: (input) => mock2.scanRegion(input),
      getInventory: async (scope, sessionId, options) => {
        const res = await baseGetInventory(scope, sessionId, options);
        if (editMidFlight && scope === "regions") {
          editMidFlight = false;
          await svc2.regionEdit({
            expectedRevision: 6,
            target: "region",
            action: "update",
            id: "floor-1f",
            name: "一楼仓储区(改)",
          });
        }
        return res;
      },
    };
    const racingSvc = new AdvisorService(racingSource, undefined, { workspaceDir: ws2 });
    await assert.rejects(
      () =>
        racingSvc.bomCalculate({
          targetItemId: "minecraft:hopper",
          quantity: 8,
          inventoryScope: "regions",
          regionIds: ["floor-1f"],
        }),
      (err: unknown) =>
        err instanceof AdvisorError &&
        err.code === "CONFLICT" &&
        err.details?.reason === "revision_conflict"
    );

    // 4. Bridge cursor invalidation mapped to SESSION_EXPIRED / CONFLICT
    const curInvalidBridge = new AimMcpDataSource({
      bridgeMode: "bridge",
      url: "http://127.0.0.1:38122/mcp",
      token: "tok",
      instancePath: "C:\\nonexistent-m9-b5",
      fetchFn: makeM9BridgeFetch({
        tools: [
          { name: "mc_status" },
          { name: "mc_knowledge" },
          { name: "mc_inventory" },
          { name: "mc_scan_region" },
        ],
        onScanRegion: (args) => {
          if (args.cursor === "stale_region_cursor") {
            return {
              isError: true,
              payload: "scan cursor invalidated by region edit",
            };
          }
          return { payload: readM8Json("scan-region-1f.json") };
        },
      }),
    });
    const curInvalidSvc = new AdvisorService(curInvalidBridge, undefined, {
      workspaceDir: createTempWorkspaceDir(),
    });
    await seedM9Regions(curInvalidSvc);
    await assert.rejects(
      () =>
        curInvalidSvc.storageGetInventory({
          scope: "regions",
          regionIds: ["floor-1f"],
          cursor: "stale_region_cursor",
        }),
      (err: unknown) => err instanceof AdvisorError && err.code === "SESSION_EXPIRED"
    );
  });
});

describe("M9 MCP Integration (createMcpServer + InMemoryTransport)", () => {
  it("exposes regionIds and includePlayer schemas and runs storage_get_inventory & bom_calculate end-to-end", async () => {
    const workspaceDir = createTempWorkspaceDir();
    const mock = new MockDataSource("default");
    const svc = new AdvisorService(mock, undefined, { workspaceDir });
    await seedM9Regions(svc);

    await withMcp(svc, false, async (client) => {
      const { tools } = await client.listTools();
      const invTool = tools.find((t) => t.name === "storage_get_inventory");
      const bomTool = tools.find((t) => t.name === "bom_calculate");
      assert.ok(invTool?.inputSchema.properties && "regionIds" in invTool.inputSchema.properties);
      assert.ok(invTool?.inputSchema.properties && "includePlayer" in invTool.inputSchema.properties);
      assert.ok(bomTool?.inputSchema.properties && "regionIds" in bomTool.inputSchema.properties);
      assert.ok(bomTool?.inputSchema.properties && "includePlayer" in bomTool.inputSchema.properties);

      // 1. storage_get_inventory(scope="regions")
      const invRes = await client.callTool({
        name: "storage_get_inventory",
        arguments: {
          scope: "regions",
          regionIds: ["floor-1f", "floor-2f"],
          includePlayer: true,
        },
      });
      assert.equal(isToolError(invRes), false);
      const invPayload = parseToolJson(invRes);
      assert.equal(invPayload.worldId, mock.getCurrentWorldId());
      const invData = invPayload.data as {
        scope: string;
        items: Array<{ itemId: string; count: number }>;
        omittedScopes: string[];
        regions: { playerItems: Array<{ itemId: string; count: number }> };
      };
      assert.equal(invData.scope, "regions");
      assert.equal(invData.items.find((i) => i.itemId === "minecraft:iron_ingot")?.count, 34);
      assert.equal(
        invData.regions.playerItems.find((i) => i.itemId === "minecraft:iron_ingot")?.count,
        5
      );
      assert.ok(invData.omittedScopes.includes("machine_slots"));
      assert.ok(invData.omittedScopes.includes("proxy_controllers"));

      // 2. bom_calculate(inventoryScope="regions", regionIds, includePlayer) -> B3 deficit 1
      const bomRes = await client.callTool({
        name: "bom_calculate",
        arguments: {
          targetItemId: "minecraft:hopper",
          quantity: 8,
          inventoryScope: "regions",
          regionIds: ["floor-1f", "floor-2f"],
          includePlayer: true,
        },
      });
      assert.equal(isToolError(bomRes), false);
      const bomPayload = parseToolJson(bomRes);
      assert.equal(bomPayload.worldId, mock.getCurrentWorldId());
      const bomData = bomPayload.data as {
        inventoryScope: string;
        regionIds: string[];
        includePlayer: boolean;
        bom: {
          inventoryKnown: boolean;
          materials: Array<{ itemKey: string; fromInventory: number; netDeficit: number | null }>;
        };
        inventoryCoverage: { status: string; completeWithinScope: boolean };
        uncertainty: { mode: string; isProvisional: boolean };
      };
      assert.equal(bomData.inventoryScope, "regions");
      assert.deepEqual(bomData.regionIds, ["floor-1f", "floor-2f"]);
      assert.equal(bomData.includePlayer, true);
      assert.equal(bomData.bom.inventoryKnown, true);
      assert.equal(
        bomData.bom.materials.find((m) => m.itemKey === "minecraft:iron_ingot")?.netDeficit,
        1
      );
      assert.equal(bomData.inventoryCoverage.status, "complete");
      assert.equal(bomData.uncertainty.mode, "exact");
      assert.equal(bomData.uncertainty.isProvisional, false);

      // 3. B4 partial over MCP
      mock.setRegionScanFaults({ barrelFault: "unloaded_chunk" });
      const partialRes = await client.callTool({
        name: "bom_calculate",
        arguments: {
          targetItemId: "minecraft:hopper",
          quantity: 8,
          inventoryScope: "regions",
          regionIds: ["floor-1f"],
          includePlayer: true,
        },
      });
      assert.equal(isToolError(partialRes), false);
      const partialData = parseToolJson(partialRes).data as {
        bom: { materials: Array<{ itemKey: string; netDeficit: number | null }> };
        inventoryCoverage: { status: string; missingScopeSummary?: string };
        uncertainty: { mode: string; isProvisional: boolean };
      };
      assert.equal(
        partialData.bom.materials.find((m) => m.itemKey === "minecraft:iron_ingot")?.netDeficit,
        19
      );
      assert.equal(partialData.inventoryCoverage.status, "partial");
      assert.equal(partialData.uncertainty.mode, "provisional_partial");
      assert.equal(partialData.uncertainty.isProvisional, true);
      assert.ok(partialData.inventoryCoverage.missingScopeSummary);
      mock.setRegionScanFaults(undefined);

      // 4. Error propagation over MCP: INVALID_ARGUMENT & NOT_FOUND
      const badCombo = await client.callTool({
        name: "bom_calculate",
        arguments: {
          targetItemId: "minecraft:hopper",
          quantity: 8,
          inventoryScope: "player_inventory",
          regionIds: ["floor-1f"],
        },
      });
      assert.equal(isToolError(badCombo), true);
      assert.equal((parseToolJson(badCombo).error as { code?: string })?.code, "INVALID_ARGUMENT");

      const badRegion = await client.callTool({
        name: "storage_get_inventory",
        arguments: {
          scope: "regions",
          regionIds: ["no-such-region"],
        },
      });
      assert.equal(isToolError(badRegion), true);
      assert.equal((parseToolJson(badRegion).error as { code?: string })?.code, "NOT_FOUND");
    });
  });
});
