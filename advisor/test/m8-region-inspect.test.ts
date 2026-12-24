import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { AdvisorService } from "../src/advisor-service.js";
import { AimMcpDataSource } from "../src/aim-mcp-data-source.js";
import { AdvisorError } from "../src/errors.js";
import { createMcpServer } from "../src/mcp-server.js";
import { MockDataSource } from "../src/mock-data-source.js";

const tempDirs: string[] = [];

function createTempWorkspaceDir(prefix = "mineagent-m8-"): string {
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

function readM4Text(name: string): string {
  return readFileSync(new URL(`../../test/fixtures/m4/${name}`, import.meta.url), "utf8");
}

function readM8Json<T>(name: string): T {
  return JSON.parse(
    readFileSync(new URL(`../../test/fixtures/m8/${name}`, import.meta.url), "utf8")
  ) as T;
}

function makeM8BridgeFetch(opts: {
  serverName?: string;
  statusJson?: Record<string, unknown>;
  knowledgeJson?: Record<string, unknown>;
  tools: Array<{ name: string }>;
  onScanRegion?: (args: Record<string, unknown>) => { isError?: boolean; payload: unknown };
  onHighlight?: (args: Record<string, unknown>) => unknown;
}): typeof fetch {
  const statusJson =
    opts.statusJson ?? readM4Json<Record<string, unknown>>("bridge-status-normal.json");
  const knowledgeJson =
    opts.knowledgeJson ?? readM4Json<Record<string, unknown>>("knowledge-full.json");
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
            serverInfo: {
              name: opts.serverName ?? "mineagent-bridge",
              version: "0.4.0",
            },
          },
        }),
        { status: 200, headers: { "mcp-session-id": "m8-sid" } }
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
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: { content: [{ type: "text", text: JSON.stringify(statusJson) }] },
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
            result: { content: [{ type: "text", text: invText }] },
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
      if (name === "mc_highlight") {
        const res = opts.onHighlight?.(args) ?? {
          ok: true,
          action: args.action,
          active: args.action === "highlight",
          dimension: args.dimension ?? null,
          positions: args.positions ?? [],
          durationSeconds: args.durationSeconds ?? 15,
        };
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: { content: [{ type: "text", text: JSON.stringify(res) }] },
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
  const client = new Client({ name: "m8-test-client", version: "0.4.0" });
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

async function seedStandardM8Regions(service: AdvisorService): Promise<void> {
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
    id: "nether-zone",
    name: "下界区域",
    type: "custom",
    dimension: "minecraft:the_nether",
    shape: "cuboid",
    cornerA: { x: 0, y: 60, z: 0 },
    cornerB: { x: 10, y: 72, z: 10 },
  });
}

describe("M8.1 candidate scan, polygon/floor filtering & capability/argument guards", () => {
  it("separates 1F (Y=56..65) and 2F (Y=66..75) cleanly and includes ordinaryBlocksNote", async () => {
    const workspaceDir = createTempWorkspaceDir();
    const mock = new MockDataSource("default");
    const service = new AdvisorService(mock, undefined, { workspaceDir });
    await seedStandardM8Regions(service);

    const scan1f = await service.regionInspect({ regionIds: ["floor-1f"] });
    const ids1f = new Set(scan1f.data.devices.map((d) => d.sourceId));
    assert.equal(ids1f.has("double_chest:minecraft:overworld:101,64,-18|102,64,-18"), true);
    assert.equal(ids1f.has("hopper:minecraft:overworld:103,64,-18"), true);
    assert.equal(ids1f.has("barrel:minecraft:overworld:104,64,-18"), true);
    assert.equal(ids1f.has("proxy_controller:minecraft:overworld:106,64,-18"), true);
    assert.equal(ids1f.has("chest:minecraft:overworld:102,67,-18"), false);
    assert.equal(ids1f.has("furnace:minecraft:overworld:104,67,-18"), false);
    assert.equal(ids1f.has("smoker:minecraft:overworld:105,67,-18"), false);
    assert.ok(scan1f.data.ordinaryBlocksNote.includes("world_inspect_block"));
    assert.equal(
      scan1f.data.coverage.ordinaryBlocksNote,
      scan1f.data.ordinaryBlocksNote
    );

    const scan2f = await service.regionInspect({ regionIds: ["floor-2f"] });
    const ids2f = new Set(scan2f.data.devices.map((d) => d.sourceId));
    assert.equal(ids2f.has("chest:minecraft:overworld:102,67,-18"), true);
    assert.equal(ids2f.has("furnace:minecraft:overworld:104,67,-18"), true);
    assert.equal(ids2f.has("smoker:minecraft:overworld:105,67,-18"), true);
    assert.equal(ids2f.has("double_chest:minecraft:overworld:101,64,-18|102,64,-18"), false);
    assert.equal(ids2f.has("barrel:minecraft:overworld:104,64,-18"), false);
    assert.ok(scan2f.data.ordinaryBlocksNote.includes("world_inspect_block"));
  });

  it("scans polygon regions with PIP filtering and prunes non-intersecting corner chunks", async () => {
    const workspaceDir = createTempWorkspaceDir();
    const mock = new MockDataSource("default");
    const service = new AdvisorService(mock, undefined, { workspaceDir });

    // L-shaped polygon whose bbox reaches x=130 (unloaded chunk cx=8 at z=-64..-49),
    // while in z=-24..-12 it only spans x=96..105 (so proxy_controller at x=106 and unloaded cx=8 at z=-18 are excluded).
    await service.regionEdit({
      expectedRevision: 0,
      target: "region",
      action: "create",
      id: "poly-l",
      name: "L型多边形区",
      type: "storage",
      dimension: "minecraft:overworld",
      shape: "polygon",
      vertices: [
        { x: 96, z: -64 },
        { x: 130, z: -64 },
        { x: 130, z: -48 },
        { x: 105, z: -48 },
        { x: 105, z: -12 },
        { x: 96, z: -12 },
      ],
      minY: 56,
      maxY: 65,
    });

    const scanPoly = await service.regionInspect({ regionIds: ["poly-l"] });
    const polyIds = new Set(scanPoly.data.devices.map((d) => d.sourceId));
    assert.equal(polyIds.has("double_chest:minecraft:overworld:101,64,-18|102,64,-18"), true);
    assert.equal(polyIds.has("hopper:minecraft:overworld:103,64,-18"), true);
    assert.equal(polyIds.has("barrel:minecraft:overworld:104,64,-18"), true);
    // x=106 is inside bbox [96..130] but outside polygon footprint at z=-18
    assert.equal(polyIds.has("proxy_controller:minecraft:overworld:106,64,-18"), false);
    // chunk (cx=8, cz=-2) at z=-32..-17 is inside bbox but pruned against L-polygon; only (cx=8, cz=-4/-3) intersects.
    assert.ok(scanPoly.data.coverage.requestedChunks > 0);
  });

  it("rejects cross-dimension regionIds, unknown regionIds, and legacy AIM/v0.3 Bridge lacking mc_scan_region", async () => {
    const workspaceDir = createTempWorkspaceDir();
    const mock = new MockDataSource("default");
    const mockSvc = new AdvisorService(mock, undefined, { workspaceDir });
    await seedStandardM8Regions(mockSvc);

    await assert.rejects(
      () => mockSvc.regionInspect({ regionIds: ["floor-1f", "nether-zone"] }),
      (err: unknown) =>
        err instanceof AdvisorError &&
        err.code === "INVALID_ARGUMENT" &&
        err.details?.reason === "cross_dimension_regions"
    );

    await assert.rejects(
      () => mockSvc.regionInspect({ regionIds: ["does-not-exist"] }),
      (err: unknown) => err instanceof AdvisorError && err.code === "NOT_FOUND"
    );

    // Legacy AIM without mc_scan_region
    const legacyAim = new AimMcpDataSource({
      bridgeMode: "aim",
      url: "http://127.0.0.1:38121/mcp",
      token: "tok",
      instancePath: "C:\\nonexistent-m8-aim",
      fetchFn: makeM8BridgeFetch({
        serverName: "agentinminecraft",
        statusJson: readM4Json("aim-legacy-status.json"),
        tools: readM4Json("tools-list-legacy-aim.json"),
      }),
    });
    const aimSvc = new AdvisorService(legacyAim, undefined, { workspaceDir });
    await aimSvc.regionEdit({
      expectedRevision: 0,
      target: "region",
      action: "create",
      id: "aim-r1",
      name: "AIM-R1",
      dimension: "minecraft:overworld",
      shape: "cuboid",
      cornerA: { x: 96, y: 56, z: -24 },
      cornerB: { x: 112, y: 65, z: -8 },
    });
    await assert.rejects(
      () => aimSvc.regionInspect({ regionIds: ["aim-r1"] }),
      (err: unknown) => err instanceof AdvisorError && err.code === "CAPABILITY_UNAVAILABLE"
    );

    // Legacy v0.3 Bridge without mc_scan_region
    const v03Bridge = new AimMcpDataSource({
      bridgeMode: "bridge",
      url: "http://127.0.0.1:38122/mcp",
      token: "tok",
      instancePath: "C:\\nonexistent-m8-v03",
      fetchFn: makeM8BridgeFetch({
        tools: readM4Json("tools-list-bridge.json"),
      }),
    });
    const v03Svc = new AdvisorService(v03Bridge, undefined, { workspaceDir });
    const v03Profile = await v03Svc.packGetProfile();
    assert.equal(v03Profile.data.capabilities.includes("world.inspect_area"), false);
    assert.equal(v03Profile.data.capabilities.includes("storage.regions"), false);
    await v03Svc.regionEdit({
      expectedRevision: 0,
      target: "region",
      action: "create",
      id: "v03-r1",
      name: "V03-R1",
      dimension: "minecraft:overworld",
      shape: "cuboid",
      cornerA: { x: 96, y: 56, z: -24 },
      cornerB: { x: 112, y: 65, z: -8 },
    });
    await assert.rejects(
      () => v03Svc.regionInspect({ regionIds: ["v03-r1"] }),
      (err: unknown) => err instanceof AdvisorError && err.code === "CAPABILITY_UNAVAILABLE"
    );
  });
});

describe("M8.2 deviceSummary, repeatable pagination, explicit cursor parity, capabilities, adjacency & ui_highlight", () => {
  it("aggregates deviceSummary across full union independent of display page/limit and supports repeatable default limit=20 pagination", async () => {
    const workspaceDir = createTempWorkspaceDir();
    // 25 devices across 3 (blockId, kind, category) groups
    const allDevices = Array.from({ length: 25 }, (_, idx) => {
      if (idx < 15) {
        return {
          sourceId: `chest:minecraft:overworld:${100 + idx},64,-18`,
          blockId: "minecraft:chest",
          blockName: "Chest",
          kind: "chest",
          category: "storage" as const,
          positions: [{ x: 100 + idx, y: 64, z: -18 }],
          regionIds: ["r-25"],
          distance: 1 + idx,
          facing: "north",
          capabilities: ["items" as const],
          adjacentDevices: [],
        };
      }
      if (idx < 22) {
        return {
          sourceId: `furnace:minecraft:overworld:${100 + idx},64,-18`,
          blockId: "minecraft:furnace",
          blockName: "Furnace",
          kind: "furnace",
          category: "machine" as const,
          positions: [{ x: 100 + idx, y: 64, z: -18 }],
          regionIds: ["r-25"],
          distance: 1 + idx,
          facing: "south",
          capabilities: ["items" as const],
          adjacentDevices: [],
        };
      }
      return {
        sourceId: `infuser:minecraft:overworld:${100 + idx},64,-18`,
        blockId: "mekanism:metallurgic_infuser",
        blockName: "Metallurgic Infuser",
        kind: "generic_machine",
        category: "machine" as const,
        positions: [{ x: 100 + idx, y: 64, z: -18 }],
        regionIds: ["r-25"],
        distance: 1 + idx,
        facing: "west",
        capabilities: ["items" as const, "fluids" as const, "energy" as const],
        adjacentDevices: [],
      };
    });

    const fullSummary = [
      { blockId: "minecraft:chest", blockName: "Chest", kind: "chest", category: "storage" as const, count: 15 },
      { blockId: "minecraft:furnace", blockName: "Furnace", kind: "furnace", category: "machine" as const, count: 7 },
      { blockId: "mekanism:metallurgic_infuser", blockName: "Metallurgic Infuser", kind: "generic_machine", category: "machine" as const, count: 3 },
    ];

    const bridgeSource = new AimMcpDataSource({
      bridgeMode: "bridge",
      url: "http://127.0.0.1:38122/mcp",
      token: "tok",
      instancePath: "C:\\nonexistent-m8-page",
      fetchFn: makeM8BridgeFetch({
        tools: [{ name: "mc_status" }, { name: "mc_knowledge" }, { name: "mc_inventory" }, { name: "mc_scan_region" }],
        onScanRegion: (args) => {
          const reqPage = Number(args.page ?? 0);
          const reqLimit = Number(args.limit ?? 20);
          const slice = allDevices.slice(reqPage * reqLimit, (reqPage + 1) * reqLimit);
          return {
            payload: {
              regionsRevision: args.regionsRevision,
              dimension: "minecraft:overworld",
              coverage: {
                requestedChunks: 4,
                loadedChunks: 4,
                unloadedChunks: 0,
                unloadedDirections: [],
                scannedCandidates: 25,
                skippedCandidates: 0,
                unverifiedSources: 0,
                ordinaryBlocksNote: "Chunk block-entity scan covers block entities only.",
                truncated: false,
                completeWithinScope: true,
                samplingWindow: {
                  startedAt: "2026-12-24T02:00:00.000Z",
                  completedAt: "2026-12-24T02:00:00.040Z",
                },
              },
              deviceSummary: fullSummary,
              devices: slice,
              pagination: {
                page: reqPage,
                pageSize: reqLimit,
                totalDevices: 25,
                hasMorePages: (reqPage + 1) * reqLimit < 25,
              },
              scanCursor: null,
              hasMoreBatches: false,
            },
          };
        },
      }),
    });

    const svc = new AdvisorService(bridgeSource, undefined, { workspaceDir });
    await svc.regionEdit({
      expectedRevision: 0,
      target: "region",
      action: "create",
      id: "r-25",
      name: "25设备区",
      dimension: "minecraft:overworld",
      shape: "cuboid",
      cornerA: { x: 96, y: 60, z: -24 },
      cornerB: { x: 130, y: 70, z: -10 },
    });

    // Default limit=20 -> page 0 has 20 items, page 1 has 5 items; deviceSummary invariant across pages & repeats
    const p0 = await svc.regionInspect({ regionIds: ["r-25"] });
    const p0Repeat = await svc.regionInspect({ regionIds: ["r-25"], page: 0 });
    const p1 = await svc.regionInspect({ regionIds: ["r-25"], page: 1 });

    assert.equal(p0.data.pagination.pageSize, 20);
    assert.equal(p0.data.pagination.totalDevices, 25);
    assert.equal(p0.data.pagination.hasMorePages, true);
    assert.equal(p0.data.devices.length, 20);
    assert.deepEqual(p0.data.devices.map((d) => d.sourceId), p0Repeat.data.devices.map((d) => d.sourceId));

    assert.equal(p1.data.pagination.page, 1);
    assert.equal(p1.data.pagination.pageSize, 20);
    assert.equal(p1.data.pagination.totalDevices, 25);
    assert.equal(p1.data.pagination.hasMorePages, false);
    assert.equal(p1.data.devices.length, 5);
    assert.deepEqual(p0.data.deviceSummary, fullSummary);
    assert.deepEqual(p1.data.deviceSummary, fullSummary);

    // Zero overlap and complete 25-device coverage
    const combinedIds = new Set([
      ...p0.data.devices.map((d) => d.sourceId),
      ...p1.data.devices.map((d) => d.sourceId),
    ]);
    assert.equal(combinedIds.size, 25);

    // Explicit cursor parity (M6-R1a): preserves Bridge full-batch deviceSummary and totalDevices on final slice
    const explicitFinal = await svc.regionInspect({
      regionIds: ["r-25"],
      cursor: "batch_cur_1",
      page: 1,
      limit: 20,
    });
    assert.equal(explicitFinal.data.devices.length, 5);
    assert.equal(explicitFinal.data.pagination.hasMorePages, false);
    assert.equal(explicitFinal.data.pagination.totalDevices, 25);
    assert.deepEqual(explicitFinal.data.deviceSummary, fullSummary);
  });

  it("exposes facing, readable capabilities (items/fluids/energy), adjacentDevices relations, filters, and highlights 2F chest (B2)", async () => {
    const workspaceDir = createTempWorkspaceDir();
    const bridgeSource = new AimMcpDataSource({
      bridgeMode: "bridge",
      url: "http://127.0.0.1:38122/mcp",
      token: "tok",
      instancePath: "C:\\nonexistent-m8-2f",
      fetchFn: makeM8BridgeFetch({
        tools: [
          { name: "mc_status" },
          { name: "mc_knowledge" },
          { name: "mc_inventory" },
          { name: "mc_scan_region" },
          { name: "mc_highlight" },
        ],
        onScanRegion: (args) => {
          const regions = (args.regions as Array<{ id: string }>) ?? [];
          const filter = args.deviceFilter as { blockId?: string; kind?: string; category?: string } | undefined;
          const f1 = readM8Json<{ devices: Array<Record<string, unknown>>; deviceSummary: Array<Record<string, unknown>> }>("scan-region-1f.json");
          const f2 = readM8Json<{ devices: Array<Record<string, unknown>>; deviceSummary: Array<Record<string, unknown>> }>("scan-region-2f.json");

          let pool: Array<Record<string, unknown>> = [];
          if (regions.some((r) => r.id === "floor-1f")) pool.push(...f1.devices);
          if (regions.some((r) => r.id === "floor-2f")) pool.push(...f2.devices);
          if (filter) {
            pool = pool.filter((d) => {
              if (filter.blockId && d.blockId !== filter.blockId) return false;
              if (filter.kind && d.kind !== filter.kind) return false;
              if (filter.category && d.category !== filter.category) return false;
              return true;
            });
          }
          return {
            payload: {
              ...f2,
              regionsRevision: args.regionsRevision,
              devices: pool,
              pagination: { page: 0, pageSize: 256, totalDevices: pool.length, hasMorePages: false },
            },
          };
        },
      }),
    });

    const svc = new AdvisorService(bridgeSource, undefined, {
      workspaceDir,
      enableClientUiTools: true,
    });
    await seedStandardM8Regions(svc);

    // 1F adjacency: hopper -> barrel verified_connected, hopper -> chest position_adjacent
    const res1f = await svc.regionInspect({ regionIds: ["floor-1f"] });
    const hopper = res1f.data.devices.find((d) => d.kind === "hopper");
    assert.ok(hopper);
    assert.equal(hopper.facing, "east");
    assert.deepEqual(hopper.capabilities, ["items"]);
    assert.equal(
      hopper.adjacentDevices.find((a) => a.blockId === "minecraft:barrel")?.relation,
      "verified_connected"
    );
    assert.equal(
      hopper.adjacentDevices.find((a) => a.blockId === "minecraft:chest")?.relation,
      "position_adjacent"
    );

    // 2F capabilities (items, fluids, energy) + null facing for unsided pipe + adjacency distinction
    const res2f = await svc.regionInspect({ regionIds: ["floor-2f"] });
    const infuser = res2f.data.devices.find(
      (d) => d.blockId === "mekanism:metallurgic_infuser"
    );
    assert.ok(infuser);
    assert.equal(infuser.facing, "west");
    assert.deepEqual(infuser.capabilities, ["items", "fluids", "energy"]);
    assert.equal(infuser.summary?.fluidTanks, 1);
    assert.equal(infuser.summary?.energyStored, 12000);
    assert.equal(
      infuser.adjacentDevices.find((a) => a.blockId === "pipez:item_pipe")?.relation,
      "verified_connected"
    );
    assert.equal(
      infuser.adjacentDevices.find((a) => a.blockId === "minecraft:smoker")?.relation,
      "position_adjacent"
    );
    const pipe = res2f.data.devices.find((d) => d.blockId === "pipez:item_pipe");
    assert.equal(pipe?.facing, null);

    // Device filters on MockDataSource (blockId, kind, category)
    const mockSvc = new AdvisorService(new MockDataSource("default"), undefined, {
      workspaceDir: createTempWorkspaceDir(),
      enableClientUiTools: true,
    });
    await seedStandardM8Regions(mockSvc);

    const byBlockId = await mockSvc.regionInspect({
      regionIds: ["floor-1f", "floor-2f"],
      deviceFilter: { blockId: "minecraft:chest" },
    });
    assert.equal(byBlockId.data.devices.every((d) => d.blockId === "minecraft:chest"), true);
    assert.equal(byBlockId.data.pagination.totalDevices, 2);

    const byKind = await mockSvc.regionInspect({
      regionIds: ["floor-2f"],
      deviceFilter: { kind: "furnace" },
    });
    assert.equal(byKind.data.devices.length, 1);
    assert.equal(byKind.data.devices[0]?.blockId, "minecraft:furnace");

    const byCategory = await mockSvc.regionInspect({
      regionIds: ["floor-1f"],
      deviceFilter: { category: "proxy_controller" },
    });
    assert.equal(byCategory.data.devices.length, 1);
    assert.equal(byCategory.data.devices[0]?.blockId, "functionalstorage:storage_controller");

    // Locate 2F chest from region_inspect into ui_highlight (B2)
    const chest2fScan = await mockSvc.regionInspect({
      regionIds: ["floor-2f"],
      deviceFilter: { kind: "chest" },
    });
    assert.equal(chest2fScan.data.devices.length, 1);
    const chest2f = chest2fScan.data.devices[0]!;
    assert.deepEqual(chest2f.positions, [{ x: 102, y: 67, z: -18 }]);

    const hl = await mockSvc.uiHighlight({
      action: "highlight",
      dimension: "minecraft:overworld",
      positions: chest2f.positions,
      expectedBlockId: chest2f.blockId,
      label: "2F Chest",
    });
    assert.equal(hl.data.ok, true);
    assert.equal(hl.data.active, true);
    assert.deepEqual(hl.data.positions, [{ x: 102, y: 67, z: -18 }]);
  });
});

describe("M8.3 multi-region dedup, cross-boundary double chest & unloaded partner (B2, B6)", () => {
  it("deduplicates overlapping 1F+overlap vs 1F+2F without double-counting shared sources", async () => {
    const workspaceDir = createTempWorkspaceDir();
    const f1 = readM8Json<{
      devices: Array<{ sourceId: string; regionIds: string[] }>;
      sources: Array<{ sourceId: string; regionIds: string[]; items: Array<{ itemId: string; count: number }> }>;
      proxySources: Array<{ sourceId: string }>;
    }>("scan-region-1f.json");
    const f2 = readM8Json<{
      devices: Array<{ sourceId: string; regionIds: string[] }>;
      sources: Array<{ sourceId: string; regionIds: string[]; items: Array<{ itemId: string; count: number }> }>;
      machineSources: Array<{ sourceId: string }>;
    }>("scan-region-2f.json");

    // Simulate Bridge scanning each requested region union; overlap-1f shares double_chest, hopper, barrel with floor-1f
    const bridgeSource = new AimMcpDataSource({
      bridgeMode: "bridge",
      url: "http://127.0.0.1:38122/mcp",
      token: "tok",
      instancePath: "C:\\nonexistent-m8-b2",
      fetchFn: makeM8BridgeFetch({
        tools: [{ name: "mc_status" }, { name: "mc_knowledge" }, { name: "mc_inventory" }, { name: "mc_scan_region" }],
        onScanRegion: (args) => {
          const reqRegions = (args.regions as Array<{ id: string }>).map((r) => r.id);
          const sharedIds = new Set([
            "double_chest:minecraft:overworld:101,64,-18|102,64,-18",
            "hopper:minecraft:overworld:103,64,-18",
            "barrel:minecraft:overworld:104,64,-18",
          ]);
          const devices: Array<Record<string, unknown>> = [];
          const sources: Array<Record<string, unknown>> = [];
          const machineSources: Array<Record<string, unknown>> = [];
          const proxySources: Array<Record<string, unknown>> = [];

          const has1f = reqRegions.includes("floor-1f");
          const hasOverlap = reqRegions.includes("overlap-1f");
          const has2f = reqRegions.includes("floor-2f");

          if (has1f || hasOverlap) {
            for (const d of f1.devices) {
              const rids: string[] = [];
              if (has1f) rids.push("floor-1f");
              if (hasOverlap && sharedIds.has(d.sourceId)) rids.push("overlap-1f");
              if (rids.length > 0) devices.push({ ...d, regionIds: rids });
            }
            for (const s of f1.sources) {
              const rids: string[] = [];
              if (has1f) rids.push("floor-1f");
              if (hasOverlap && sharedIds.has(s.sourceId)) rids.push("overlap-1f");
              if (rids.length > 0) sources.push({ ...s, regionIds: rids });
            }
            if (has1f) proxySources.push(...f1.proxySources);
          }
          if (has2f) {
            devices.push(...f2.devices);
            sources.push(...f2.sources);
            machineSources.push(...f2.machineSources);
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
                scannedCandidates: devices.length,
                skippedCandidates: 0,
                unverifiedSources: 0,
                ordinaryBlocksNote:
                  "Chunk block-entity scan covers block entities only; ordinary blocks without block entities require point inspection via world_inspect_block.",
                truncated: false,
                completeWithinScope: true,
                samplingWindow: {
                  startedAt: "2026-12-24T02:00:00.000Z",
                  completedAt: "2026-12-24T02:00:00.050Z",
                },
              },
              devices,
              sources,
              machineSources,
              proxySources,
              pagination: {
                page: 0,
                pageSize: 256,
                totalDevices: devices.length,
                totalSources: sources.length,
                hasMorePages: false,
              },
              scanCursor: null,
              hasMoreBatches: false,
            },
          };
        },
      }),
    });

    const svc = new AdvisorService(bridgeSource, undefined, { workspaceDir });
    await seedStandardM8Regions(svc);

    const listed = await svc.regionList();
    const byId = new Map(listed.data.regions.map((r) => [r.id, r]));
    const toTarget = (id: string) => {
      const r = byId.get(id)!;
      return { id: r.id, name: r.name, type: r.type, dimension: r.dimension, geometry: r.geometry };
    };

    // 1F alone vs 1F + overlap vs 1F + 2F via regionInspect
    const dev1f = await svc.regionInspect({ regionIds: ["floor-1f"] });
    const dev1fOverlap = await svc.regionInspect({ regionIds: ["floor-1f", "overlap-1f"] });
    const dev1f2f = await svc.regionInspect({ regionIds: ["floor-1f", "floor-2f"] });

    assert.equal(dev1f.data.pagination.totalDevices, 4);
    assert.equal(dev1fOverlap.data.pagination.totalDevices, 4);
    assert.equal(dev1f2f.data.pagination.totalDevices, 7);

    const sharedChest = dev1fOverlap.data.devices.find(
      (d) => d.sourceId === "double_chest:minecraft:overworld:101,64,-18|102,64,-18"
    );
    assert.deepEqual(sharedChest?.regionIds, ["floor-1f", "overlap-1f"]);

    // Verify deduplicated physical sources in inventory mode (B2: 23 -> 23 -> 34)
    const inv1f = await bridgeSource.scanRegion({
      regionsRevision: listed.data.revision,
      regions: [toTarget("floor-1f")],
      mode: "inventory",
    });
    const inv1fOverlap = await bridgeSource.scanRegion({
      regionsRevision: listed.data.revision,
      regions: [toTarget("floor-1f"), toTarget("overlap-1f")],
      mode: "inventory",
    });
    const inv1f2f = await bridgeSource.scanRegion({
      regionsRevision: listed.data.revision,
      regions: [toTarget("floor-1f"), toTarget("floor-2f")],
      mode: "inventory",
    });

    assert.equal(inv1f.data.items?.[0]?.count, 23);
    assert.equal(inv1fOverlap.data.items?.[0]?.count, 23);
    assert.equal(inv1fOverlap.data.pagination.totalSources, 2);
    assert.equal(inv1f2f.data.items?.[0]?.count, 34);
    assert.equal(inv1f2f.data.pagination.totalSources, 3);
  });

  it("counts cross-boundary double chest once with both halves and marks unloaded partner as unverified without force-loading", async () => {
    const workspaceDir = createTempWorkspaceDir();
    const mock = new MockDataSource("default");
    const mockSvc = new AdvisorService(mock, undefined, { workspaceDir });

    // Region ends at x=101 -> double chest (101,64,-18)|(102,64,-18) crosses boundary
    await mockSvc.regionEdit({
      expectedRevision: 0,
      target: "region",
      action: "create",
      id: "cross-half-only",
      name: "半箱跨界区",
      type: "storage",
      dimension: "minecraft:overworld",
      shape: "cuboid",
      cornerA: { x: 96, y: 60, z: -24 },
      cornerB: { x: 101, y: 65, z: -16 },
    });
    // Region reaches x=127 while partner half at x=128 is in unloaded chunk cx=8
    await mockSvc.regionEdit({
      expectedRevision: 1,
      target: "region",
      action: "create",
      id: "unloaded-partner-zone",
      name: "未加载伙伴区",
      type: "storage",
      dimension: "minecraft:overworld",
      shape: "cuboid",
      cornerA: { x: 126, y: 60, z: -20 },
      cornerB: { x: 127, y: 66, z: -16 },
    });

    const crossRes = await mockSvc.regionInspect({ regionIds: ["cross-half-only"] });
    const crossChests = crossRes.data.devices.filter((d) => d.kind === "double_chest");
    assert.equal(crossChests.length, 1);
    assert.equal(crossChests[0]?.crossesBoundary, true);
    assert.deepEqual(crossChests[0]?.positions, [
      { x: 101, y: 64, z: -18 },
      { x: 102, y: 64, z: -18 },
    ]);

    const unloadedRes = await mockSvc.regionInspect({ regionIds: ["unloaded-partner-zone"] });
    const unloadedChest = unloadedRes.data.devices.find((d) => d.kind === "double_chest");
    assert.ok(unloadedChest);
    assert.equal(unloadedChest.crossesBoundary, true);
    assert.equal(unloadedChest.partial, true);
    assert.equal(unloadedChest.unverified, true);
    assert.equal(unloadedChest.unverifiedReason, "partner_chunk_unloaded");
    assert.deepEqual(unloadedChest.positions, [
      { x: 127, y: 64, z: -18 },
      { x: 128, y: 64, z: -18 },
    ]);
    assert.equal(unloadedRes.data.coverage.unverifiedSources, 1);
    assert.equal(unloadedRes.data.coverage.completeWithinScope, false);
    assert.equal(
      unloadedRes.data.coverage.unverifiedSourceDetails?.[0]?.reason,
      "partner_chunk_unloaded"
    );

    // Also verify Bridge fixture unverified double chest passthrough through AimMcpDataSource
    const bridgeSvc = new AdvisorService(
      new AimMcpDataSource({
        bridgeMode: "bridge",
        url: "http://127.0.0.1:38122/mcp",
        token: "tok",
        instancePath: "C:\\nonexistent-m8-unverified",
        fetchFn: makeM8BridgeFetch({
          tools: [{ name: "mc_status" }, { name: "mc_knowledge" }, { name: "mc_inventory" }, { name: "mc_scan_region" }],
          onScanRegion: () => ({ payload: readM8Json("scan-region-cross-boundary-unverified.json") }),
        }),
      }),
      undefined,
      { workspaceDir: createTempWorkspaceDir() }
    );
    await bridgeSvc.regionEdit({
      expectedRevision: 0,
      target: "region",
      action: "create",
      id: "unloaded-partner-zone",
      name: "未加载伙伴区",
      dimension: "minecraft:overworld",
      shape: "cuboid",
      cornerA: { x: 126, y: 60, z: -20 },
      cornerB: { x: 127, y: 66, z: -16 },
    });
    const bridgeUnverified = await bridgeSvc.regionInspect({
      regionIds: ["unloaded-partner-zone"],
    });
    assert.equal(bridgeUnverified.data.coverage.unverifiedSources, 1);
    assert.equal(bridgeUnverified.data.coverage.unloadedChunks, 1);
    assert.equal(bridgeUnverified.data.coverage.completeWithinScope, false);
    assert.equal(bridgeUnverified.data.devices[0]?.unverifiedReason, "partner_chunk_unloaded");
    assert.ok((bridgeUnverified.data.warnings?.length ?? 0) > 0);
  });
});

describe("M8.4 freshness, non-persistence in regions.json & cursor invalidation (B5)", () => {
  it("records samplingWindow per query without persisting scan/sampling state into regions.json", async () => {
    const workspaceDir = createTempWorkspaceDir();
    const mock = new MockDataSource("default");
    const service = new AdvisorService(mock, undefined, { workspaceDir });
    await seedStandardM8Regions(service);

    const inspectRes = await service.regionInspect({ regionIds: ["floor-1f"] });
    const startedMs = Date.parse(inspectRes.data.samplingWindow.startedAt);
    const completedMs = Date.parse(inspectRes.data.samplingWindow.completedAt);
    assert.ok(Number.isFinite(startedMs) && Number.isFinite(completedMs));
    assert.ok(startedMs <= completedMs);

    const world = (await mock.getProfile()).data.world;
    const archivePath = service.getRegionStore().getArchivePath(world);
    const persisted = JSON.parse(readFileSync(archivePath, "utf8")) as Record<string, unknown>;

    assert.equal(persisted.schemaVersion, 1);
    assert.equal("samplingWindow" in persisted, false);
    assert.equal("devices" in persisted, false);
    assert.equal("deviceSummary" in persisted, false);
    assert.equal("coverage" in persisted, false);
    assert.equal("items" in persisted, false);
    assert.ok(Array.isArray(persisted.regions) && persisted.regions.length === 4);
  });

  it("invalidates scan cursors on region_edit bounds/name update, reloadData(), restartWorld(), and setOpenToLan(true)", async () => {
    const workspaceDir = createTempWorkspaceDir();
    const mock = new MockDataSource("default");
    const service = new AdvisorService(mock, undefined, { workspaceDir });

    await service.regionEdit({
      expectedRevision: 0,
      target: "region",
      action: "create",
      id: "large-scan",
      name: "大区域",
      dimension: "minecraft:overworld",
      shape: "cuboid",
      cornerA: { x: 0, y: 60, z: -32 },
      cornerB: { x: 160, y: 70, z: 160 },
    });

    // 1. region_edit updating region name/bounds invalidates old scan cursor
    const b1 = await service.regionInspect({ regionIds: ["large-scan"] });
    assert.equal(b1.data.hasMoreBatches, true);
    assert.ok(b1.data.scanCursor);

    await service.regionEdit({
      expectedRevision: 1,
      target: "region",
      action: "update",
      id: "large-scan",
      name: "大区域-已改名",
      minY: 58,
      maxY: 72,
    });
    await assert.rejects(
      () => service.regionInspect({ regionIds: ["large-scan"], cursor: b1.data.scanCursor! }),
      (err: unknown) =>
        err instanceof AdvisorError &&
        (err.code === "SESSION_EXPIRED" || err.code === "CONFLICT")
    );

    // 2. reloadData() (/reload) invalidates old scan cursor
    const b2 = await service.regionInspect({ regionIds: ["large-scan"] });
    assert.ok(b2.data.scanCursor);
    mock.reloadData();
    await assert.rejects(
      () => service.regionInspect({ regionIds: ["large-scan"], cursor: b2.data.scanCursor! }),
      (err: unknown) => err instanceof AdvisorError && err.code === "SESSION_EXPIRED"
    );

    // 3. restartWorld() invalidates old scan cursor
    const b3 = await service.regionInspect({ regionIds: ["large-scan"] });
    assert.ok(b3.data.scanCursor);
    mock.restartWorld();
    await assert.rejects(
      () => service.regionInspect({ regionIds: ["large-scan"], cursor: b3.data.scanCursor! }),
      (err: unknown) => err instanceof AdvisorError && err.code === "SESSION_EXPIRED"
    );

    // 4. setOpenToLan(true) blocks with NOT_SINGLEPLAYER
    mock.setOpenToLan(true);
    await assert.rejects(
      () => service.regionInspect({ regionIds: ["large-scan"] }),
      (err: unknown) => err instanceof AdvisorError && err.code === "NOT_SINGLEPLAYER"
    );
  });

  it("maps AimMcpDataSource Bridge error strings for cursor invalidation, revision mismatch, dimension mismatch, and LAN", async () => {
    const workspaceDir = createTempWorkspaceDir();
    let injectedErrorText: string | null = null;
    let overridePayloadRevision: number | null = null;

    const bridgeSource = new AimMcpDataSource({
      bridgeMode: "bridge",
      url: "http://127.0.0.1:38122/mcp",
      token: "tok",
      instancePath: "C:\\nonexistent-m8-errmap",
      fetchFn: makeM8BridgeFetch({
        tools: [{ name: "mc_status" }, { name: "mc_knowledge" }, { name: "mc_inventory" }, { name: "mc_scan_region" }],
        onScanRegion: (args) => {
          if (injectedErrorText) {
            return { isError: true, payload: injectedErrorText };
          }
          const base = readM8Json<Record<string, unknown>>("scan-region-1f.json");
          return {
            payload: {
              ...base,
              regionsRevision: overridePayloadRevision ?? args.regionsRevision,
            },
          };
        },
      }),
    });

    const svc = new AdvisorService(bridgeSource, undefined, { workspaceDir });
    await svc.regionEdit({
      expectedRevision: 0,
      target: "region",
      action: "create",
      id: "r-map",
      name: "ErrorMapRegion",
      dimension: "minecraft:overworld",
      shape: "cuboid",
      cornerA: { x: 96, y: 56, z: -24 },
      cornerB: { x: 112, y: 65, z: -8 },
    });

    const cases: Array<{ bridgeError: string; expectedCode: string }> = [
      {
        bridgeError: "scan cursor invalidated by region edit or reload",
        expectedCode: "SESSION_EXPIRED",
      },
      {
        bridgeError: "region revision mismatch: expected 1, got 2",
        expectedCode: "CONFLICT",
      },
      {
        bridgeError: "dimension mismatch for continuation cursor",
        expectedCode: "SESSION_EXPIRED",
      },
      {
        bridgeError: "not singleplayer: open to LAN",
        expectedCode: "NOT_SINGLEPLAYER",
      },
    ];

    for (const tc of cases) {
      injectedErrorText = tc.bridgeError;
      await assert.rejects(
        () => svc.regionInspect({ regionIds: ["r-map"], cursor: "stale_cur" }),
        (err: unknown) => err instanceof AdvisorError && err.code === tc.expectedCode,
        `Expected ${tc.expectedCode} for "${tc.bridgeError}"`
      );
    }

    injectedErrorText = null;
    overridePayloadRevision = 99;
    await assert.rejects(
      () => svc.regionInspect({ regionIds: ["r-map"] }),
      (err: unknown) => err instanceof AdvisorError && err.code === "CONFLICT"
    );
  });
});

describe("M8 MCP integration (createMcpServer + InMemoryTransport)", () => {
  it("runs end-to-end region_edit -> region_inspect -> ui_highlight and enforces error codes over MCP", async () => {
    const workspaceDir = createTempWorkspaceDir();
    const mock = new MockDataSource("default");
    const service = new AdvisorService(mock, undefined, {
      workspaceDir,
      enableClientUiTools: true,
    });

    await withMcp(service, true, async (client) => {
      const { tools } = await client.listTools();
      assert.ok(tools.some((t) => t.name === "region_inspect"));

      // Create 1F & 2F regions
      for (const [idx, region] of [
        {
          id: "mcp-1f",
          name: "一楼仓储",
          type: "仓储",
          cornerA: { x: 96, y: 56, z: -24 },
          cornerB: { x: 112, y: 65, z: -8 },
        },
        {
          id: "mcp-2f",
          name: "二楼机房",
          type: "机房",
          cornerA: { x: 96, y: 66, z: -24 },
          cornerB: { x: 112, y: 75, z: -8 },
        },
      ].entries()) {
        const res = await client.callTool({
          name: "region_edit",
          arguments: {
            expectedRevision: idx,
            target: "region",
            action: "create",
            dimension: "minecraft:overworld",
            shape: "cuboid",
            ...region,
          },
        });
        assert.equal(isToolError(res), false);
      }

      // Inspect 2F filtered to chest -> locate 2F chest -> ui_highlight
      const inspect2f = await client.callTool({
        name: "region_inspect",
        arguments: {
          regionIds: ["mcp-2f"],
          deviceFilter: { kind: "chest" },
          page: 0,
          limit: 20,
        },
      });
      assert.equal(isToolError(inspect2f), false);
      const payload2f = parseToolJson(inspect2f);
      assert.equal(payload2f.worldId, mock.getCurrentWorldId());
      const data2f = payload2f.data as {
        regionsRevision: number;
        ordinaryBlocksNote: string;
        samplingWindow: { startedAt: string; completedAt: string };
        deviceSummary: Array<{ blockId: string; count: number }>;
        devices: Array<{ blockId: string; positions: Array<{ x: number; y: number; z: number }> }>;
      };
      assert.equal(data2f.regionsRevision, 2);
      assert.ok(data2f.ordinaryBlocksNote.includes("world_inspect_block"));
      assert.ok(data2f.samplingWindow.startedAt <= data2f.samplingWindow.completedAt);
      assert.equal(data2f.devices.length, 1);
      assert.equal(data2f.deviceSummary[0]?.count, 1);

      const chest = data2f.devices[0]!;
      const hlRes = await client.callTool({
        name: "ui_highlight",
        arguments: {
          action: "highlight",
          dimension: "minecraft:overworld",
          positions: chest.positions,
          expectedBlockId: chest.blockId,
          label: "2F Chest from region_inspect",
        },
      });
      assert.equal(isToolError(hlRes), false);
      assert.equal((parseToolJson(hlRes).data as { active: boolean }).active, true);

      // Unknown regionId -> NOT_FOUND
      const missingRes = await client.callTool({
        name: "region_inspect",
        arguments: { regionIds: ["unknown-region"] },
      });
      assert.equal(isToolError(missingRes), true);
      assert.equal((parseToolJson(missingRes).error as { code?: string })?.code, "NOT_FOUND");
    });

    // Legacy Bridge lacking mc_scan_region returns CAPABILITY_UNAVAILABLE over MCP
    const legacyBridge = new AimMcpDataSource({
      bridgeMode: "bridge",
      url: "http://127.0.0.1:38122/mcp",
      token: "tok",
      instancePath: "C:\\nonexistent-m8-mcp-legacy",
      fetchFn: makeM8BridgeFetch({
        tools: readM4Json("tools-list-bridge.json"),
      }),
    });
    const legacySvc = new AdvisorService(legacyBridge, undefined, { workspaceDir });
    await legacySvc.regionEdit({
      expectedRevision: 0,
      target: "region",
      action: "create",
      id: "legacy-1f",
      name: "Legacy1F",
      dimension: "minecraft:overworld",
      shape: "cuboid",
      cornerA: { x: 96, y: 56, z: -24 },
      cornerB: { x: 112, y: 65, z: -8 },
    });

    await withMcp(legacySvc, false, async (client) => {
      const res = await client.callTool({
        name: "region_inspect",
        arguments: { regionIds: ["legacy-1f"] },
      });
      assert.equal(isToolError(res), true);
      assert.equal((parseToolJson(res).error as { code?: string })?.code, "CAPABILITY_UNAVAILABLE");
    });
  });
});
