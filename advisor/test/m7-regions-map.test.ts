import assert from "node:assert/strict";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { AdvisorService } from "../src/advisor-service.js";
import { AimMcpDataSource } from "../src/aim-mcp-data-source.js";
import type { GameDataSource, PlayerContext } from "../src/contracts.js";
import { AdvisorError } from "../src/errors.js";
import { createMcpServer } from "../src/mcp-server.js";
import { MockDataSource } from "../src/mock-data-source.js";
import {
  buildCuboidGeometry,
  buildPolygonGeometry,
  isBlockInGeometry,
  isBlockInPolygonXZ,
  normalizeRegionType,
  RegionStore,
} from "../src/regions.js";

const tempDirs: string[] = [];

function createTempWorkspaceDir(prefix = "mineagent-m7-"): string {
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

function makeM7BridgeFetch(opts: {
  statusJson?: Record<string, unknown>;
  knowledgeJson?: Record<string, unknown>;
  tools: Array<{ name: string }>;
  onMapOverlay?: (args: Record<string, unknown>) => unknown;
  onImportFrontiers?: (args: Record<string, unknown>) => unknown;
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
            serverInfo: { name: "mineagent-bridge", version: "0.3.0" },
          },
        }),
        { status: 200, headers: { "mcp-session-id": "m7-sid" } }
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
      if (name === "mc_map_overlay") {
        const res = opts.onMapOverlay?.(args) ?? {
          ok: true,
          action: args.action,
          shownRegions: Array.isArray(args.regions) ? args.regions.length : 0,
          shownWaypoints: Array.isArray(args.waypoints) ? args.waypoints.length : 0,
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
      if (name === "mc_map_import_frontiers") {
        const res = opts.onImportFrontiers?.(args) ?? {
          ok: true,
          dimensionFilter: (args.dimension as string | undefined) ?? null,
          frontiers: [],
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
  const client = new Client({ name: "m7-test-client", version: "0.4.0" });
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

describe("M7.1 geometry, coordinate rounding, PIP & validation", () => {
  it("floors negative coordinates toward -Infinity and checks inclusive cuboid bounds", () => {
    const geom = buildCuboidGeometry(
      { x: -10.2, y: 65.9, z: -0.1 },
      { x: -10.0, y: 56.0, z: -10.9 },
      "minecraft:overworld"
    );
    assert.deepEqual(geom, {
      kind: "cuboid",
      minX: -11,
      maxX: -10,
      minY: 56,
      maxY: 65,
      minZ: -11,
      maxZ: -1,
    });

    const cases: Array<{ pos: { x: number; y: number; z: number }; expected: boolean }> = [
      { pos: { x: -11, y: 56, z: -11 }, expected: true },
      { pos: { x: -10, y: 65, z: -1 }, expected: true },
      { pos: { x: -12, y: 56, z: -11 }, expected: false },
      { pos: { x: -9, y: 65, z: -1 }, expected: false },
      { pos: { x: -10, y: 55, z: -5 }, expected: false },
      { pos: { x: -10, y: 66, z: -5 }, expected: false },
      { pos: { x: -10, y: 60, z: 0 }, expected: false },
    ];
    for (const tc of cases) {
      assert.equal(isBlockInGeometry(geom, tc.pos), tc.expected, JSON.stringify(tc));
    }
  });

  it("evaluates polygon X-Z inclusion using block center (x+0.5, z+0.5) on horizontal/vertical & diagonal edges and separates stacked Y floors (B1)", () => {
    // Axis-aligned square polygon [0..4] x [0..4] and right triangle with diagonal (0,0)->(4,4)
    const square = buildPolygonGeometry(
      [
        { x: 0, z: 0 },
        { x: 4, z: 0 },
        { x: 4, z: 4 },
        { x: 0, z: 4 },
      ],
      56,
      65,
      "minecraft:overworld"
    );
    assert.equal(isBlockInPolygonXZ(square.vertices, 0, 0), true); // center (0.5, 0.5) interior
    assert.equal(isBlockInPolygonXZ(square.vertices, 3, 3), true); // center (3.5, 3.5) interior
    assert.equal(isBlockInPolygonXZ(square.vertices, -1, 0), false); // center (-0.5, 0.5) outside
    assert.equal(isBlockInPolygonXZ(square.vertices, 4, 2), false); // center (4.5, 2.5) outside

    // Diagonal edge (0,0) -> (4,4) passes exactly through centers (0.5,0.5), (1.5,1.5), (2.5,2.5), (3.5,3.5)
    const diag = buildPolygonGeometry(
      [
        { x: 0, z: 0 },
        { x: 4, z: 4 },
        { x: 4, z: 0 },
      ],
      56,
      65,
      "minecraft:overworld"
    );
    const diagCases: Array<{ bx: number; bz: number; inside: boolean; label: string }> = [
      { bx: 0, bz: 0, inside: true, label: "on diagonal edge (0.5,0.5)" },
      { bx: 1, bz: 1, inside: true, label: "on diagonal edge (1.5,1.5)" },
      { bx: 2, bz: 2, inside: true, label: "on diagonal edge (2.5,2.5)" },
      { bx: 3, bz: 3, inside: true, label: "on diagonal edge (3.5,3.5)" },
      { bx: 2, bz: 1, inside: true, label: "strictly inside (2.5,1.5)" },
      { bx: 1, bz: 2, inside: false, label: "strictly outside diagonal (1.5,2.5)" },
      { bx: -1, bz: -1, inside: false, label: "outside before diagonal start (-0.5,-0.5)" },
      { bx: 4, bz: 4, inside: false, label: "outside past diagonal end (4.5,4.5)" },
      { bx: 4, bz: 0, inside: false, label: "outside vertical edge (4.5,0.5)" },
    ];
    for (const tc of diagCases) {
      assert.equal(isBlockInPolygonXZ(diag.vertices, tc.bx, tc.bz), tc.inside, tc.label);
    }

    // Negative diagonal edge (-4,-4) -> (0,0) -> (0,-4)
    const negDiag = buildPolygonGeometry(
      [
        { x: -4.1, z: -4.1 }, // floors to (-5,-5)
        { x: 0.9, z: 0.9 },   // floors to (0,0)
        { x: 0.2, z: -4.9 },  // floors to (0,-5)
      ],
      66,
      75,
      "minecraft:overworld"
    );
    assert.equal(isBlockInPolygonXZ(negDiag.vertices, -2, -2), true); // center (-1.5,-1.5) on (-5,-5)->(0,0)

    // Floor separation: Y=65 in 1F, Y=66 in 2F (same X/Z footprint)
    const floor1 = buildPolygonGeometry(
      [
        { x: 96, z: -24 },
        { x: 112, z: -24 },
        { x: 112, z: -12 },
        { x: 96, z: -12 },
      ],
      56,
      65,
      "minecraft:overworld"
    );
    const floor2 = buildPolygonGeometry(floor1.vertices, 66, 75, "minecraft:overworld");

    assert.equal(isBlockInGeometry(floor1, { x: 102, y: 65, z: -18 }), true);
    assert.equal(isBlockInGeometry(floor2, { x: 102, y: 65, z: -18 }), false);
    assert.equal(isBlockInGeometry(floor1, { x: 102, y: 66, z: -18 }), false);
    assert.equal(isBlockInGeometry(floor2, { x: 102, y: 66, z: -18 }), true);
  });

  it("rejects invalid polygons, inverted/out-of-bounds Y ranges, and missing/cross dimensions with INVALID_ARGUMENT", () => {
    const badPolygons: Array<{
      label: string;
      vertices: Array<{ x: number; z: number }>;
      minY: number;
      maxY: number;
      dimension: string;
    }> = [
      {
        label: "bowtie self-intersecting polygon",
        vertices: [
          { x: 0, z: 0 },
          { x: 4, z: 4 },
          { x: 4, z: 0 },
          { x: 0, z: 4 },
        ],
        minY: 60,
        maxY: 70,
        dimension: "minecraft:overworld",
      },
      {
        label: "180-degree collinear foldback",
        vertices: [
          { x: 0, z: 0 },
          { x: 4, z: 0 },
          { x: 2, z: 0 },
          { x: 4, z: 4 },
          { x: 0, z: 4 },
        ],
        minY: 60,
        maxY: 70,
        dimension: "minecraft:overworld",
      },
      {
        label: "zero-area collinear polygon",
        vertices: [
          { x: 0, z: 0 },
          { x: 2, z: 0 },
          { x: 4, z: 0 },
        ],
        minY: 60,
        maxY: 70,
        dimension: "minecraft:overworld",
      },
      {
        label: "fewer than 3 distinct vertices after collapsing duplicates",
        vertices: [
          { x: 0, z: 0 },
          { x: 0, z: 0 },
          { x: 4, z: 0 },
          { x: 0, z: 0 },
        ],
        minY: 60,
        maxY: 70,
        dimension: "minecraft:overworld",
      },
      {
        label: "minY > maxY",
        vertices: [
          { x: 0, z: 0 },
          { x: 4, z: 0 },
          { x: 4, z: 4 },
        ],
        minY: 70,
        maxY: 60,
        dimension: "minecraft:overworld",
      },
      {
        label: "overworld minY < -64",
        vertices: [
          { x: 0, z: 0 },
          { x: 4, z: 0 },
          { x: 4, z: 4 },
        ],
        minY: -65,
        maxY: 70,
        dimension: "minecraft:overworld",
      },
      {
        label: "overworld maxY > 319",
        vertices: [
          { x: 0, z: 0 },
          { x: 4, z: 0 },
          { x: 4, z: 4 },
        ],
        minY: 60,
        maxY: 320,
        dimension: "minecraft:overworld",
      },
      {
        label: "nether maxY > 255",
        vertices: [
          { x: 0, z: 0 },
          { x: 4, z: 0 },
          { x: 4, z: 4 },
        ],
        minY: 10,
        maxY: 256,
        dimension: "minecraft:the_nether",
      },
      {
        label: "nether minY < 0",
        vertices: [
          { x: 0, z: 0 },
          { x: 4, z: 0 },
          { x: 4, z: 4 },
        ],
        minY: -1,
        maxY: 120,
        dimension: "minecraft:the_nether",
      },
    ];

    for (const tc of badPolygons) {
      assert.throws(
        () => buildPolygonGeometry(tc.vertices, tc.minY, tc.maxY, tc.dimension),
        (err: unknown) => err instanceof AdvisorError && err.code === "INVALID_ARGUMENT",
        `Expected INVALID_ARGUMENT for ${tc.label}`
      );
    }

    // Cross-dimension corner & missing/empty dimension rejections via RegionStore
    assert.throws(
      () =>
        buildCuboidGeometry(
          { x: 0, y: 64, z: 0, dimension: "minecraft:overworld" },
          { x: 5, y: 70, z: 5, dimension: "minecraft:the_nether" },
          "minecraft:overworld"
        ),
      (err: unknown) => err instanceof AdvisorError && err.code === "INVALID_ARGUMENT"
    );

    const workspaceDir = createTempWorkspaceDir();
    const store = new RegionStore({ baseDir: workspaceDir });
    const mock = new MockDataSource("default");
    return mock.getProfile().then(async (profile) => {
      for (const badDim of ["", "   ", "invalid_dim_without_colon"]) {
        await assert.rejects(
          () =>
            store.edit(profile.data.world, {
              expectedRevision: 0,
              target: "region",
              action: "create",
              name: "BadDim",
              dimension: badDim,
              shape: "cuboid",
              cornerA: { x: 0, y: 64, z: 0 },
              cornerB: { x: 2, y: 66, z: 2 },
            }),
          (err: unknown) => err instanceof AdvisorError && err.code === "INVALID_ARGUMENT"
        );
      }

      // Custom dimension bounds from mc_knowledge.dimensions are respected
      await assert.rejects(
        () =>
          store.edit(
            profile.data.world,
            {
              expectedRevision: 0,
              target: "region",
              action: "create",
              name: "CustomHeightExceeded",
              dimension: "pack:mining_dim",
              shape: "cuboid",
              cornerA: { x: 0, y: 0, z: 0 },
              cornerB: { x: 4, y: 128, z: 4 },
            },
            [{ id: "pack:mining_dim", minY: 0, maxY: 127 }]
          ),
        (err: unknown) => err instanceof AdvisorError && err.code === "INVALID_ARGUMENT"
      );
    });
  });
});

describe("M7.2 region/waypoint CRUD, types/aliases, duplicate names & waypoint capture", () => {
  it("normalizes canonical and Chinese aliases and rejects unknown region types", () => {
    const aliasCases: Array<[string, string]> = [
      ["storage", "storage"],
      ["仓储", "storage"],
      ["仓储区", "storage"],
      ["production", "production"],
      ["产线", "production"],
      ["机房", "production"],
      ["生产", "production"],
      ["workspace", "workspace"],
      ["工作区", "workspace"],
      ["custom", "custom"],
      ["自定义", "custom"],
      [" STORAGE ", "storage"],
    ];
    for (const [raw, expected] of aliasCases) {
      assert.equal(normalizeRegionType(raw), expected, `alias=${raw}`);
    }
    for (const bad of ["", "   ", "nether_hub", "仓库"]) {
      assert.throws(
        () => normalizeRegionType(bad),
        (err: unknown) => err instanceof AdvisorError && err.code === "INVALID_ARGUMENT"
      );
    }
  });

  it("supports create/list/rename/update bounds/delete, duplicate name disambiguation, and waypoint sources", async () => {
    const workspaceDir = createTempWorkspaceDir();
    const mock = new MockDataSource("default");
    const service = new AdvisorService(mock, undefined, { workspaceDir });

    // Create 1F storage (Chinese alias) & 2F production (Chinese alias) & duplicate-named storage
    const r1 = await service.regionEdit({
      expectedRevision: 0,
      target: "region",
      action: "create",
      name: "仓储区",
      type: "仓储",
      dimension: "minecraft:overworld",
      shape: "polygon",
      vertices: [
        { x: 96, z: -24 },
        { x: 112, z: -24 },
        { x: 112, z: -12 },
        { x: 96, z: -12 },
      ],
      minY: 56,
      maxY: 65,
      color: "#38bdf8",
    });
    assert.equal(r1.data.revision, 1);
    assert.equal(r1.data.region?.type, "storage");
    assert.equal(r1.data.region?.color, "#38BDF8");
    assert.equal(r1.data.invalidatedScanCursors, true);

    const r2 = await service.regionEdit({
      expectedRevision: 1,
      target: "region",
      action: "create",
      name: "机房",
      type: "机房",
      dimension: "minecraft:overworld",
      shape: "cuboid",
      cornerA: { x: 96, y: 66, z: -24 },
      cornerB: { x: 112, y: 75, z: -12 },
    });
    assert.equal(r2.data.revision, 2);
    assert.equal(r2.data.region?.type, "production");

    // Duplicate name allowed with distinct unique ID
    const rDup = await service.regionEdit({
      expectedRevision: 2,
      target: "region",
      action: "create",
      name: "仓储区",
      type: "仓储区",
      dimension: "minecraft:overworld",
      shape: "cuboid",
      cornerA: { x: -20, y: 60, z: -20 },
      cornerB: { x: -10, y: 68, z: -10 },
    });
    assert.equal(rDup.data.revision, 3);
    assert.notEqual(rDup.data.region?.id, r1.data.region?.id);

    // Waypoints: explicit (floored), fromPlayerPosition, and fromCrosshair
    const wpExplicit = await service.regionEdit({
      expectedRevision: 3,
      target: "waypoint",
      action: "create",
      name: "矿井入口",
      dimension: "minecraft:overworld",
      position: { x: -10.2, y: 64.9, z: -10.0 },
    });
    assert.deepEqual(wpExplicit.data.waypoint?.position, { x: -11, y: 64, z: -10 });

    const wpPlayer = await service.regionEdit({
      expectedRevision: 4,
      target: "waypoint",
      action: "create",
      name: "立足点",
      fromPlayerPosition: true,
    });
    assert.equal(wpPlayer.data.waypoint?.dimension, "minecraft:overworld");
    assert.deepEqual(wpPlayer.data.waypoint?.position, { x: 12, y: 64, z: -8 });
    assert.equal(wpPlayer.data.waypoint?.source?.backend, "player_position");

    const wpCrosshair = await service.regionEdit({
      expectedRevision: 5,
      target: "waypoint",
      action: "create",
      name: "熔炉标记",
      fromCrosshair: true,
    });
    assert.equal(wpCrosshair.data.waypoint?.dimension, "minecraft:overworld");
    assert.deepEqual(wpCrosshair.data.waypoint?.position, { x: 14, y: 64, z: -8 });
    assert.equal(wpCrosshair.data.waypoint?.source?.backend, "crosshair");
    assert.equal(wpCrosshair.data.waypoint?.source?.blockId, "minecraft:furnace");

    // List checks duplicateNameCount, boundsSummary, ambiguousNames, and filters
    const listedAll = await service.regionList();
    assert.equal(listedAll.data.revision, 6);
    assert.equal(listedAll.data.regions.length, 3);
    assert.equal(listedAll.data.waypoints.length, 3);
    assert.deepEqual(listedAll.data.ambiguousNames, ["仓储区"]);

    const dupItems = listedAll.data.regions.filter((r) => r.name === "仓储区");
    assert.equal(dupItems.length, 2);
    for (const item of dupItems) {
      assert.equal(item.duplicateNameCount, 2);
      assert.equal(item.boundsSummary.dimension, "minecraft:overworld");
    }

    const filteredStorage = await service.regionList({ kind: "regions", type: "仓储" });
    assert.equal(filteredStorage.data.regions.length, 2);
    assert.equal(filteredStorage.data.waypoints.length, 0);

    // Rename + update bounds on r2
    const renamed = await service.regionEdit({
      expectedRevision: 6,
      target: "region",
      action: "update",
      id: r2.data.region!.id,
      name: "二楼机房",
      minY: 66,
      maxY: 78,
    });
    assert.equal(renamed.data.revision, 7);
    assert.equal(renamed.data.region?.name, "二楼机房");
    assert.equal(renamed.data.region?.geometry.maxY, 78);

    // Delete duplicate region and waypoint
    const delReg = await service.regionEdit({
      expectedRevision: 7,
      target: "region",
      action: "delete",
      id: rDup.data.region!.id,
    });
    assert.equal(delReg.data.deletedId, rDup.data.region!.id);

    const delWp = await service.regionEdit({
      expectedRevision: 8,
      target: "waypoint",
      action: "delete",
      id: wpExplicit.data.waypoint!.id,
    });
    assert.equal(delWp.data.deletedId, wpExplicit.data.waypoint!.id);

    const afterDel = await service.regionList();
    assert.equal(afterDel.data.revision, 9);
    assert.equal(afterDel.data.regions.length, 2);
    assert.equal(afterDel.data.waypoints.length, 2);
    assert.deepEqual(afterDel.data.ambiguousNames, []);
  });

  it("floors fractional negative player coordinates for fromPlayerPosition and rejects empty crosshair", async () => {
    const workspaceDir = createTempWorkspaceDir();
    const base = new MockDataSource("default");
    let lookingAtNull = false;
    const customSource: GameDataSource = {
      kind: base.kind,
      getProfile: (sid) => base.getProfile(sid),
      async getPlayerContext(sid) {
        const res = await base.getPlayerContext(sid);
        const data: PlayerContext = {
          ...res.data,
          position: { x: -10.2, y: 64.8, z: -10.0 },
          lookingAt: lookingAtNull ? null : res.data.lookingAt,
        };
        return { ...res, data };
      },
      queryRecipes: (input) => base.queryRecipes(input),
      getInventory: (scope, sid, opts) => base.getInventory(scope, sid, opts),
      getQuestProgress: (sid) => base.getQuestProgress(sid),
    };
    const svc = new AdvisorService(customSource, undefined, { workspaceDir });

    const wp = await svc.regionEdit({
      expectedRevision: 0,
      target: "waypoint",
      action: "create",
      name: "NegativePlayerFloor",
      fromPlayerPosition: true,
    });
    assert.deepEqual(wp.data.waypoint?.position, { x: -11, y: 64, z: -10 });

    // Both flags true -> INVALID_ARGUMENT
    await assert.rejects(
      () =>
        svc.regionEdit({
          expectedRevision: 1,
          target: "waypoint",
          action: "create",
          name: "BothFlags",
          fromPlayerPosition: true,
          fromCrosshair: true,
        }),
      (err: unknown) => err instanceof AdvisorError && err.code === "INVALID_ARGUMENT"
    );

    // Empty crosshair -> NOT_FOUND
    lookingAtNull = true;
    await assert.rejects(
      () =>
        svc.regionEdit({
          expectedRevision: 1,
          target: "waypoint",
          action: "create",
          name: "EmptyCrosshair",
          fromCrosshair: true,
        }),
      (err: unknown) => err instanceof AdvisorError && err.code === "NOT_FOUND"
    );
  });
});

describe("M7.3 persistence, save isolation, concurrency, atomic write, corruption & fingerprint", () => {
  it("persists across restartWorld() and keeps same-name Save B completely isolated (B1)", async () => {
    const workspaceDir = createTempWorkspaceDir();
    const mock = new MockDataSource("default");
    const service = new AdvisorService(mock, undefined, { workspaceDir });

    await service.regionEdit({
      expectedRevision: 0,
      target: "region",
      action: "create",
      id: "warehouse-1f",
      name: "一楼仓储区",
      type: "storage",
      dimension: "minecraft:overworld",
      shape: "cuboid",
      cornerA: { x: 96, y: 56, z: -24 },
      cornerB: { x: 112, y: 65, z: -12 },
    });
    await service.regionEdit({
      expectedRevision: 1,
      target: "waypoint",
      action: "create",
      id: "wp-furnace",
      name: "主熔炉",
      fromCrosshair: true,
    });

    // Restart same world -> new sessionId, data preserved
    const worldIdA = mock.getCurrentWorldId();
    const newSession = mock.restartWorld();
    const afterRestart = await service.regionList({ sessionId: newSession });
    assert.equal(afterRestart.worldId, worldIdA);
    assert.equal(afterRestart.data.revision, 2);
    assert.equal(afterRestart.data.regions.length, 1);
    assert.equal(afterRestart.data.waypoints.length, 1);

    // Switch to same-name Save B ("same-name-alt" and "same-name-alt-save") -> completely empty
    for (const scenario of ["same-name-alt", "same-name-alt-save"] as const) {
      mock.switchScenario(scenario);
      const listB = await service.regionList();
      assert.notEqual(listB.worldId, worldIdA);
      assert.equal(listB.data.revision, 0);
      assert.deepEqual(listB.data.regions, []);
      assert.deepEqual(listB.data.waypoints, []);
    }
  });

  it("serializes concurrent region_edit calls per world, rejects stale expectedRevision with CONFLICT, and leaves zero .bak/.orig/.tmp files", async () => {
    const workspaceDir = createTempWorkspaceDir();
    const mock = new MockDataSource("default");
    const service = new AdvisorService(mock, undefined, { workspaceDir });
    const world = (await mock.getProfile()).data.world;
    const archivePath = service.getRegionStore().getArchivePath(world);
    const archiveDir = dirname(archivePath);

    // Two concurrent edits at expectedRevision=0: exactly one wins (revision 1), the other fails with CONFLICT (revision_conflict)
    const results = await Promise.allSettled([
      service.regionEdit({
        expectedRevision: 0,
        target: "region",
        action: "create",
        name: "Concurrent-A",
        dimension: "minecraft:overworld",
        shape: "cuboid",
        cornerA: { x: 0, y: 64, z: 0 },
        cornerB: { x: 4, y: 68, z: 4 },
      }),
      service.regionEdit({
        expectedRevision: 0,
        target: "region",
        action: "create",
        name: "Concurrent-B",
        dimension: "minecraft:overworld",
        shape: "cuboid",
        cornerA: { x: 10, y: 64, z: 10 },
        cornerB: { x: 14, y: 68, z: 14 },
      }),
    ]);

    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");
    assert.equal(fulfilled.length, 1);
    assert.equal(rejected.length, 1);
    const err = (rejected[0] as PromiseRejectedResult).reason;
    assert.ok(err instanceof AdvisorError);
    assert.equal(err.code, "CONFLICT");
    assert.equal(err.details?.reason, "revision_conflict");
    assert.equal(err.details?.expectedRevision, 0);
    assert.equal(err.details?.currentRevision, 1);

    // Atomic write hygiene: only regions.json in archiveDir, zero .bak/.orig/.tmp-*
    assert.equal(existsSync(archivePath), true);
    const files = readdirSync(archiveDir);
    assert.deepEqual(files, ["regions.json"]);
  });

  it("preserves corrupted regions.json raw bytes untouched on disk, throws CORRUPT_DATA, and allows explicit reset_archive", async () => {
    const workspaceDir = createTempWorkspaceDir();
    const mock = new MockDataSource("default");
    const service = new AdvisorService(mock, undefined, { workspaceDir });
    const world = (await mock.getProfile()).data.world;
    const archivePath = service.getRegionStore().getArchivePath(world);

    await service.regionEdit({
      expectedRevision: 0,
      target: "region",
      action: "create",
      name: "Initial",
      dimension: "minecraft:overworld",
      shape: "cuboid",
      cornerA: { x: 0, y: 64, z: 0 },
      cornerB: { x: 2, y: 66, z: 2 },
    });

    const corruptPayloads = [
      "{ broken-json-not-valid !!! \n  keep-me-exact",
      JSON.stringify({ schemaVersion: 99, regions: [], waypoints: [] }),
    ];

    for (const rawCorrupt of corruptPayloads) {
      writeFileSync(archivePath, rawCorrupt, "utf8");

      await assert.rejects(
        () => service.regionList(),
        (err: unknown) =>
          err instanceof AdvisorError &&
          err.code === "CORRUPT_DATA" &&
          err.details?.reason === "corrupt_regions_file" &&
          err.details?.preservedOriginal === true
      );

      await assert.rejects(
        () =>
          service.regionEdit({
            expectedRevision: 0,
            target: "region",
            action: "create",
            name: "ShouldNotOverwrite",
            dimension: "minecraft:overworld",
            shape: "cuboid",
            cornerA: { x: 0, y: 64, z: 0 },
            cornerB: { x: 1, y: 65, z: 1 },
          }),
        (err: unknown) =>
          err instanceof AdvisorError &&
          err.code === "CORRUPT_DATA" &&
          err.details?.preservedOriginal === true
      );

      // Original raw bytes on disk are completely untouched
      assert.equal(readFileSync(archivePath, "utf8"), rawCorrupt);
    }

    // Explicit reset_archive recovers cleanly without leaving .bak/.orig
    const reset = await service.regionEdit({
      expectedRevision: 0,
      target: "archive",
      action: "reset_archive",
      confirmReset: true,
    });
    assert.equal(reset.data.revision, 1);
    const listed = await service.regionList();
    assert.deepEqual(listed.data.regions, []);
    assert.deepEqual(readdirSync(dirname(archivePath)), ["regions.json"]);
  });

  it("refuses auto-merge on saveFingerprint change, blocks mutations with CONFLICT until confirm_fingerprint or reset_archive", async () => {
    const workspaceDir = createTempWorkspaceDir();
    const mock = new MockDataSource("default", { saveFingerprint: "seed=111;birth=1000" });
    const service = new AdvisorService(mock, undefined, { workspaceDir });

    const created = await service.regionEdit({
      expectedRevision: 0,
      target: "region",
      action: "create",
      id: "base-storage",
      name: "原存档仓储",
      type: "storage",
      dimension: "minecraft:overworld",
      shape: "cuboid",
      cornerA: { x: 96, y: 56, z: -24 },
      cornerB: { x: 112, y: 65, z: -12 },
    });
    assert.equal(created.data.revision, 1);
    const oldWorldId = created.worldId;

    // Recreate world at same path with new saveFingerprint
    mock.setSaveFingerprint("seed=222;birth=2000");
    const newWorldId = mock.getCurrentWorldId();
    assert.notEqual(newWorldId, oldWorldId);

    // region_list does NOT auto-merge: reports fingerprintMismatch=true and unmergedMatchingArchives
    const listedBefore = await service.regionList();
    assert.equal(listedBefore.worldId, newWorldId);
    assert.equal(listedBefore.data.revision, 0);
    assert.deepEqual(listedBefore.data.regions, []);
    assert.equal(listedBefore.data.fingerprintMismatch, true);
    assert.equal(listedBefore.data.unmergedMatchingArchives?.length, 1);
    assert.equal(listedBefore.data.unmergedMatchingArchives?.[0]?.worldId, oldWorldId);

    // region_edit mutation throws CONFLICT (save_fingerprint_mismatch)
    await assert.rejects(
      () =>
        service.regionEdit({
          expectedRevision: 0,
          target: "region",
          action: "create",
          name: "NewRegionBeforeConfirm",
          dimension: "minecraft:overworld",
          shape: "cuboid",
          cornerA: { x: 0, y: 64, z: 0 },
          cornerB: { x: 2, y: 66, z: 2 },
        }),
      (err: unknown) =>
        err instanceof AdvisorError &&
        err.code === "CONFLICT" &&
        err.details?.reason === "save_fingerprint_mismatch" &&
        err.details?.sourceWorldId === oldWorldId
    );

    // Confirm fingerprint adopting from oldWorldId
    const adopted = await service.regionEdit({
      expectedRevision: 1,
      target: "archive",
      action: "confirm_fingerprint",
      confirmFingerprintChange: true,
      sourceWorldId: oldWorldId,
    });
    assert.equal(adopted.data.revision, 2);

    const listedAfterAdopt = await service.regionList();
    assert.equal(listedAfterAdopt.data.fingerprintMismatch, false);
    assert.equal(listedAfterAdopt.data.regions.length, 1);
    assert.equal(listedAfterAdopt.data.regions[0]?.id, "base-storage");

    // Alternative path: recreate again (seed=333) and choose reset_archive instead of adopting
    mock.setSaveFingerprint("seed=333;birth=3000");
    const resetRes = await service.regionEdit({
      expectedRevision: 0,
      target: "archive",
      action: "reset_archive",
      confirmReset: true,
    });
    assert.equal(resetRes.data.revision, 1);

    const afterReset = await service.regionEdit({
      expectedRevision: 1,
      target: "region",
      action: "create",
      name: "FreshWorldRegion",
      dimension: "minecraft:overworld",
      shape: "cuboid",
      cornerA: { x: 0, y: 64, z: 0 },
      cornerB: { x: 5, y: 68, z: 5 },
    });
    assert.equal(afterReset.data.revision, 2);
  });
});

describe("M7.4 & M7.5 map overlay, MapFrontiers read-only import, map-absent degradation (B7) & MCP E2E", () => {
  it("supports ui_map_overlay show (activeFloorY), clear, and read-only import_frontiers on MockDataSource", async () => {
    const workspaceDir = createTempWorkspaceDir();
    const mock = new MockDataSource("default");
    const service = new AdvisorService(mock, undefined, {
      workspaceDir,
      enableClientUiTools: true,
    });

    const f1 = await service.regionEdit({
      expectedRevision: 0,
      target: "region",
      action: "create",
      id: "floor-1",
      name: "一楼仓储",
      type: "storage",
      dimension: "minecraft:overworld",
      shape: "cuboid",
      cornerA: { x: 96, y: 56, z: -24 },
      cornerB: { x: 112, y: 65, z: -12 },
    });
    const f2 = await service.regionEdit({
      expectedRevision: 1,
      target: "region",
      action: "create",
      id: "floor-2",
      name: "二楼产线",
      type: "production",
      dimension: "minecraft:overworld",
      shape: "cuboid",
      cornerA: { x: 96, y: 66, z: -24 },
      cornerB: { x: 112, y: 75, z: -12 },
    });
    const wp = await service.regionEdit({
      expectedRevision: 2,
      target: "waypoint",
      action: "create",
      id: "wp-main",
      name: "主基地",
      fromPlayerPosition: true,
    });

    // Show filtered by activeFloorY=64 -> only floor-1 + waypoint
    const shown1F = await service.uiMapOverlay({
      action: "show",
      activeFloorY: 64,
    });
    assert.deepEqual(shown1F.data, {
      ok: true,
      action: "show",
      shownRegions: 1,
      shownWaypoints: 1,
    });
    assert.deepEqual(
      mock.getMapOverlayState().regions.map((r) => r.id),
      [f1.data.region!.id]
    );
    assert.deepEqual(
      mock.getMapOverlayState().waypoints.map((w) => w.id),
      [wp.data.waypoint!.id]
    );

    // Show all without activeFloorY -> both floors
    const shownAll = await service.uiMapOverlay({
      action: "show",
      includeWaypoints: false,
    });
    assert.deepEqual(shownAll.data, {
      ok: true,
      action: "show",
      shownRegions: 2,
      shownWaypoints: 0,
    });
    assert.equal(mock.getMapOverlayState().regions.length, 2);
    assert.equal(f2.data.region?.id, "floor-2");

    // Clear removes only mineagent overlays
    const cleared = await service.uiMapOverlay({ action: "clear" });
    assert.deepEqual(cleared.data, {
      ok: true,
      action: "clear",
      shownRegions: 0,
      shownWaypoints: 0,
      clearedCount: 2,
    });
    assert.equal(mock.getMapOverlayState().regions.length, 0);

    // import_frontiers is strictly read-only: returns FrontierDataView entries without mutating regions.json
    const imported = await service.uiMapOverlay({
      action: "import_frontiers",
      dimension: "minecraft:overworld",
    });
    assert.equal(imported.data.ok, true);
    assert.equal("frontiers" in imported.data && imported.data.frontiers.length, 2);
    if ("frontiers" in imported.data) {
      assert.equal(imported.data.frontiers[0]?.shapeType, "VERTEX");
      assert.equal(imported.data.frontiers[0]?.importable, true);
      assert.equal(imported.data.frontiers[1]?.shapeType, "CHUNK");
      assert.equal(imported.data.frontiers[1]?.importable, false);
    }

    const regionsAfterImport = await service.regionList();
    assert.equal(regionsAfterImport.data.revision, 3);
    assert.equal(regionsAfterImport.data.regions.length, 2);
  });

  it("B7: degrades gracefully on Bridge when map mods are absent or installed-not-ready", async () => {
    const workspaceDir = createTempWorkspaceDir();
    const baseStatus = readM4Json<Record<string, unknown>>("bridge-status-normal.json");
    const baseBridge = baseStatus.bridge as Record<string, unknown>;

    // Case 1: Map mods completely absent (neither installed nor ready, tools absent)
    const absentSource = new AimMcpDataSource({
      bridgeMode: "bridge",
      url: "http://127.0.0.1:38122/mcp",
      token: "tok",
      instancePath: "C:\\nonexistent-m7-absent",
      fetchFn: makeM7BridgeFetch({
        statusJson: {
          ...baseStatus,
          bridge: {
            ...baseBridge,
            map: {
              journeymapInstalled: false,
              journeymapReady: false,
              mapfrontiersInstalled: false,
              mapfrontiersReady: false,
            },
          },
        },
        tools: [
          { name: "mc_status" },
          { name: "mc_knowledge" },
          { name: "mc_inventory" },
          { name: "mc_highlight" },
        ],
      }),
    });
    const absentSvc = new AdvisorService(absentSource, undefined, {
      workspaceDir,
      enableClientUiTools: true,
    });

    const absentProfile = await absentSvc.packGetProfile();
    assert.equal(absentProfile.data.capabilities.includes("ui.map_overlay"), false);
    assert.equal(absentProfile.data.capabilities.includes("ui.map_import"), false);
    assert.equal(absentProfile.data.capabilities.includes("ui.highlight"), true);

    // Coordinate regions & ui_highlight fallback still work without map mods
    const created = await absentSvc.regionEdit({
      expectedRevision: 0,
      target: "region",
      action: "create",
      name: "NoMapStorage",
      type: "storage",
      dimension: "minecraft:overworld",
      shape: "cuboid",
      cornerA: { x: 96, y: 56, z: -24 },
      cornerB: { x: 112, y: 65, z: -12 },
    });
    assert.equal(created.data.revision, 1);

    const listed = await absentSvc.regionList();
    assert.equal(listed.data.regions.length, 1);

    const hlFallback = await absentSvc.uiHighlight({
      action: "highlight",
      dimension: "minecraft:overworld",
      positions: [
        { x: 96, y: 56, z: -24 },
        { x: 112, y: 65, z: -12 },
      ],
      label: "NoMapStorage corners",
    });
    assert.equal(hlFallback.data.ok, true);
    assert.equal(hlFallback.data.active, true);

    // ui_map_overlay show/clear throws CAPABILITY_UNAVAILABLE with ui_highlight hint
    for (const action of ["show", "clear"] as const) {
      await assert.rejects(
        () => absentSvc.uiMapOverlay({ action }),
        (err: unknown) =>
          err instanceof AdvisorError &&
          err.code === "CAPABILITY_UNAVAILABLE" &&
          err.details?.fallbackTool === "ui_highlight" &&
          err.message.includes("ui_highlight")
      );
    }
    await assert.rejects(
      () => absentSvc.uiMapOverlay({ action: "import_frontiers" }),
      (err: unknown) => err instanceof AdvisorError && err.code === "CAPABILITY_UNAVAILABLE"
    );

    // Case 2: Map mod installed, tool registered, but plugin NOT ready (journeymapReady=false)
    const notReadySource = new AimMcpDataSource({
      bridgeMode: "bridge",
      url: "http://127.0.0.1:38122/mcp",
      token: "tok",
      instancePath: "C:\\nonexistent-m7-notready",
      fetchFn: makeM7BridgeFetch({
        statusJson: {
          ...baseStatus,
          bridge: {
            ...baseBridge,
            map: {
              journeymapInstalled: true,
              journeymapReady: false,
              mapfrontiersInstalled: true,
              mapfrontiersReady: false,
            },
          },
        },
        tools: [
          { name: "mc_status" },
          { name: "mc_knowledge" },
          { name: "mc_inventory" },
          { name: "mc_map_overlay" },
          { name: "mc_map_import_frontiers" },
        ],
      }),
    });
    const notReadySvc = new AdvisorService(notReadySource, undefined, {
      workspaceDir,
      enableClientUiTools: true,
    });
    const notReadyProfile = await notReadySvc.packGetProfile();
    assert.equal(notReadyProfile.data.capabilities.includes("ui.map_overlay"), false);
    assert.equal(notReadyProfile.data.capabilities.includes("ui.map_import"), false);

    await assert.rejects(
      () => notReadySvc.uiMapOverlay({ action: "show" }),
      (err: unknown) =>
        err instanceof AdvisorError &&
        err.code === "CAPABILITY_UNAVAILABLE" &&
        err.details?.journeymapInstalled === true &&
        err.details?.journeymapReady === false &&
        err.details?.fallbackTool === "ui_highlight"
    );

    // Case 3: Only MapFrontiers ready while JourneyMap absent -> import_frontiers works, show fails
    const mfOnlySource = new AimMcpDataSource({
      bridgeMode: "bridge",
      url: "http://127.0.0.1:38122/mcp",
      token: "tok",
      instancePath: "C:\\nonexistent-m7-mfonly",
      fetchFn: makeM7BridgeFetch({
        statusJson: {
          ...baseStatus,
          bridge: {
            ...baseBridge,
            map: {
              journeymapInstalled: false,
              journeymapReady: false,
              mapfrontiersInstalled: true,
              mapfrontiersReady: true,
            },
          },
        },
        tools: [
          { name: "mc_status" },
          { name: "mc_knowledge" },
          { name: "mc_inventory" },
          { name: "mc_map_import_frontiers" },
        ],
        onImportFrontiers: () => ({
          ok: true,
          dimensionFilter: null,
          frontiers: [
            {
              sourceFrontierId: "f-uuid-1",
              name: "MF Zone",
              dimension: "minecraft:overworld",
              color: "#22C55E",
              frontierType: "GLOBAL",
              shapeType: "VERTEX",
              vertices: [
                { x: 0, z: 0 },
                { x: 10, z: 0 },
                { x: 10, z: 10 },
              ],
              importable: true,
            },
          ],
        }),
      }),
    });
    const mfOnlySvc = new AdvisorService(mfOnlySource, undefined, {
      workspaceDir,
      enableClientUiTools: true,
    });
    const mfProfile = await mfOnlySvc.packGetProfile();
    assert.equal(mfProfile.data.capabilities.includes("ui.map_overlay"), false);
    assert.equal(mfProfile.data.capabilities.includes("ui.map_import"), true);

    const mfRes = await mfOnlySvc.uiMapOverlay({ action: "import_frontiers" });
    assert.equal(mfRes.data.ok, true);
    assert.equal("frontiers" in mfRes.data && mfRes.data.frontiers[0]?.sourceFrontierId, "f-uuid-1");
    await assert.rejects(
      () => mfOnlySvc.uiMapOverlay({ action: "show" }),
      (err: unknown) => err instanceof AdvisorError && err.code === "CAPABILITY_UNAVAILABLE"
    );
  });

  it("runs end-to-end MCP tool flow for region_edit, region_list, ui_map_overlay, and ui_highlight fallback", async () => {
    const workspaceDir = createTempWorkspaceDir();
    const baseStatus = readM4Json<Record<string, unknown>>("bridge-status-normal.json");
    const baseBridge = baseStatus.bridge as Record<string, unknown>;

    const mapCalls: Array<Record<string, unknown>> = [];
    const bridgeSource = new AimMcpDataSource({
      bridgeMode: "bridge",
      url: "http://127.0.0.1:38122/mcp",
      token: "tok",
      instancePath: "C:\\nonexistent-m7-mcp",
      fetchFn: makeM7BridgeFetch({
        statusJson: {
          ...baseStatus,
          bridge: {
            ...baseBridge,
            map: {
              journeymapInstalled: true,
              journeymapReady: true,
              mapfrontiersInstalled: true,
              mapfrontiersReady: true,
            },
          },
        },
        knowledgeJson: {
          ...readM4Json<Record<string, unknown>>("knowledge-full.json"),
          dimensions: [
            { id: "minecraft:overworld", minY: -64, maxY: 319 },
            { id: "minecraft:the_nether", minY: 0, maxY: 255 },
          ],
        },
        tools: [
          { name: "mc_status" },
          { name: "mc_knowledge" },
          { name: "mc_inventory" },
          { name: "mc_highlight" },
          { name: "mc_map_overlay" },
          { name: "mc_map_import_frontiers" },
        ],
        onMapOverlay: (args) => {
          mapCalls.push(args);
          return {
            ok: true,
            action: args.action,
            shownRegions: Array.isArray(args.regions) ? args.regions.length : 0,
            shownWaypoints: Array.isArray(args.waypoints) ? args.waypoints.length : 0,
            ...(args.action === "clear" ? { clearedCount: 1 } : {}),
          };
        },
      }),
    });

    const service = new AdvisorService(bridgeSource, undefined, {
      workspaceDir,
      enableClientUiTools: true,
    });

    await withMcp(service, true, async (client) => {
      const { tools } = await client.listTools();
      assert.ok(tools.some((t) => t.name === "region_list"));
      assert.ok(tools.some((t) => t.name === "region_edit"));
      assert.ok(tools.some((t) => t.name === "ui_map_overlay"));
      assert.ok(tools.some((t) => t.name === "ui_highlight"));

      const createRes = await client.callTool({
        name: "region_edit",
        arguments: {
          expectedRevision: 0,
          target: "region",
          action: "create",
          id: "mcp-1f",
          name: "一楼仓储",
          type: "仓储",
          dimension: "minecraft:overworld",
          shape: "cuboid",
          cornerA: { x: 96, y: 56, z: -24 },
          cornerB: { x: 112, y: 65, z: -12 },
        },
      });
      assert.equal(isToolError(createRes), false);
      const createPayload = parseToolJson(createRes);
      assert.equal((createPayload.data as { revision: number }).revision, 1);

      const listRes = await client.callTool({
        name: "region_list",
        arguments: { kind: "regions" },
      });
      assert.equal(isToolError(listRes), false);
      const listData = parseToolJson(listRes).data as { regions: Array<{ id: string }> };
      assert.deepEqual(
        listData.regions.map((r) => r.id),
        ["mcp-1f"]
      );

      const showRes = await client.callTool({
        name: "ui_map_overlay",
        arguments: { action: "show", activeFloorY: 60 },
      });
      assert.equal(isToolError(showRes), false);
      assert.equal(mapCalls.length, 1);
      assert.equal(mapCalls[0]?.action, "show");
      assert.equal(mapCalls[0]?.activeFloorY, 60);

      const clearRes = await client.callTool({
        name: "ui_map_overlay",
        arguments: { action: "clear" },
      });
      assert.equal(isToolError(clearRes), false);
      assert.equal(mapCalls[1]?.action, "clear");

      const hlRes = await client.callTool({
        name: "ui_highlight",
        arguments: {
          action: "highlight",
          dimension: "minecraft:overworld",
          positions: [{ x: 96, y: 56, z: -24 }],
        },
      });
      assert.equal(isToolError(hlRes), false);
    });

    // When map mods are absent in MockDataSource, MCP ui_map_overlay returns CAPABILITY_UNAVAILABLE and ui_highlight still works
    const noMapMock = new MockDataSource("default", { mapModsEnabled: false });
    const noMapSvc = new AdvisorService(noMapMock, undefined, {
      workspaceDir: createTempWorkspaceDir(),
      enableClientUiTools: true,
    });
    await withMcp(noMapSvc, true, async (client) => {
      const deniedMap = await client.callTool({
        name: "ui_map_overlay",
        arguments: { action: "show" },
      });
      assert.equal(isToolError(deniedMap), true);
      const err = parseToolJson(deniedMap).error as { code?: string; details?: { fallbackTool?: string } };
      assert.equal(err.code, "CAPABILITY_UNAVAILABLE");
      assert.equal(err.details?.fallbackTool, "ui_highlight");

      const okHl = await client.callTool({
        name: "ui_highlight",
        arguments: {
          action: "highlight",
          dimension: "minecraft:overworld",
          positions: [{ x: 101, y: 64, z: -18 }],
        },
      });
      assert.equal(isToolError(okHl), false);
    });
  });
});
