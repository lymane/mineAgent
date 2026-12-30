import assert from "node:assert/strict";
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { AdvisorService } from "../src/advisor-service.js";
import { AimMcpDataSource } from "../src/aim-mcp-data-source.js";
import { AdvisorError } from "../src/errors.js";
import { MockDataSource } from "../src/mock-data-source.js";

const tempDirs: string[] = [];

function createTempWorkspaceDir(prefix = "mineagent-v04-challenger-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("v0.4 Gate 2 Challenger regression probes", () => {
  it("handles 20 concurrent region_edit calls with 1 success, 19 CONFLICT, valid JSON, and zero leftover temp/backup files", async () => {
    const workspaceDir = createTempWorkspaceDir();
    const mock = new MockDataSource("default");
    const service = new AdvisorService(mock, undefined, { workspaceDir });
    const profile = await service.packGetProfile();
    const archivePath = service.getRegionStore().getArchivePath(profile.data.world);
    const archiveDir = dirname(archivePath);

    const outcomes = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        service
          .regionEdit({
            expectedRevision: 0,
            target: "region",
            action: "create",
            id: `burst-${i}`,
            name: `Burst ${i}`,
            type: "storage",
            dimension: "minecraft:overworld",
            shape: "cuboid",
            cornerA: { x: 0, y: 60, z: 0 },
            cornerB: { x: 10, y: 70, z: 10 },
          })
          .then(
            (res) => ({ ok: true as const, revision: res.data.revision }),
            (err) => ({
              ok: false as const,
              code: err instanceof AdvisorError ? err.code : "OTHER",
            })
          )
      )
    );

    const successes = outcomes.filter((o) => o.ok);
    const conflicts = outcomes.filter((o) => !o.ok && o.code === "CONFLICT");
    assert.equal(successes.length, 1);
    assert.equal(conflicts.length, 19);

    const files = readdirSync(archiveDir);
    assert.ok(files.includes("regions.json"));
    assert.equal(
      files.some((f) => f.includes(".tmp") || f.includes(".bak") || f.includes(".orig")),
      false
    );
    assert.deepEqual(
      files.filter((f) => f !== "playlog.json"),
      ["regions.json"]
    );
    const parsed = JSON.parse(readFileSync(archivePath, "utf8")) as {
      revision: number;
      regions: unknown[];
    };
    assert.equal(parsed.revision, 1);
    assert.equal(parsed.regions.length, 1);
  });

  it("rejects corrupted regions.json containing self-intersecting, zero-area, or inverted-bbox stored polygons with CORRUPT_DATA and preserves exact original bytes", async () => {
    const mock = new MockDataSource("default");
    const profile = await mock.getProfile();

    const makeArchive = (geometry: Record<string, unknown>) =>
      JSON.stringify(
        {
          schemaVersion: 1,
          worldId: profile.worldId,
          instancePath: profile.data.world.instancePath,
          savePath: profile.data.world.savePath,
          displayName: profile.data.world.displayName,
          revision: 1,
          updatedAt: "2026-12-24T00:00:00.000Z",
          regions: [
            {
              id: "corrupt-poly",
              name: "Corrupt Poly",
              type: "storage",
              dimension: "minecraft:overworld",
              geometry,
              createdAt: "2026-12-24T00:00:00.000Z",
              updatedAt: "2026-12-24T00:00:00.000Z",
            },
          ],
          waypoints: [],
        },
        null,
        2
      );

    const corruptPayloads: Array<{ label: string; raw: string }> = [
      {
        label: "self-intersecting bowtie polygon",
        raw: makeArchive({
          kind: "polygon",
          vertices: [
            { x: 0, z: 0 },
            { x: 4, z: 4 },
            { x: 4, z: 0 },
            { x: 0, z: 4 },
          ],
          minY: 60,
          maxY: 70,
          bbox: { minX: 0, maxX: 4, minZ: 0, maxZ: 4 },
        }),
      },
      {
        label: "zero-area collinear polygon",
        raw: makeArchive({
          kind: "polygon",
          vertices: [
            { x: 0, z: 0 },
            { x: 2, z: 0 },
            { x: 4, z: 0 },
          ],
          minY: 60,
          maxY: 70,
          bbox: { minX: 0, maxX: 4, minZ: 0, maxZ: 0 },
        }),
      },
      {
        label: "inverted polygon bbox",
        raw: makeArchive({
          kind: "polygon",
          vertices: [
            { x: 0, z: 0 },
            { x: 4, z: 0 },
            { x: 4, z: 4 },
          ],
          minY: 60,
          maxY: 70,
          bbox: { minX: 99, maxX: -5, minZ: 0, maxZ: 4 },
        }),
      },
      {
        label: "180-deg collinear foldback polygon",
        raw: makeArchive({
          kind: "polygon",
          vertices: [
            { x: 0, z: 0 },
            { x: 4, z: 0 },
            { x: 2, z: 0 },
            { x: 0, z: 4 },
          ],
          minY: 60,
          maxY: 70,
          bbox: { minX: 0, maxX: 4, minZ: 0, maxZ: 4 },
        }),
      },
      {
        label: "vertex-mismatched polygon bbox",
        raw: makeArchive({
          kind: "polygon",
          vertices: [
            { x: 0, z: 0 },
            { x: 4, z: 0 },
            { x: 4, z: 4 },
          ],
          minY: 60,
          maxY: 70,
          bbox: { minX: 0, maxX: 10, minZ: 0, maxZ: 4 },
        }),
      },
      {
        label: "duplicate non-consecutive polygon vertex",
        raw: makeArchive({
          kind: "polygon",
          vertices: [
            { x: 0, z: 0 },
            { x: 4, z: 0 },
            { x: 4, z: 4 },
            { x: 0, z: 0 },
            { x: 0, z: 4 },
          ],
          minY: 60,
          maxY: 70,
          bbox: { minX: 0, maxX: 4, minZ: 0, maxZ: 4 },
        }),
      },
      {
        label: "inverted cuboid bounds",
        raw: makeArchive({
          kind: "cuboid",
          minX: 10,
          maxX: 0,
          minY: 60,
          maxY: 70,
          minZ: 0,
          maxZ: 10,
        }),
      },
    ];

    for (const tc of corruptPayloads) {
      const workspaceDir = createTempWorkspaceDir();
      const service = new AdvisorService(mock, undefined, { workspaceDir });
      await service.regionEdit({
        expectedRevision: 0,
        target: "region",
        action: "create",
        id: "seed",
        name: "Seed",
        type: "custom",
        dimension: "minecraft:overworld",
        shape: "cuboid",
        cornerA: { x: 0, y: 60, z: 0 },
        cornerB: { x: 5, y: 65, z: 5 },
      });

      const archivePath = service.getRegionStore().getArchivePath(profile.data.world);
      const origBytes = Buffer.from(tc.raw, "utf8");
      writeFileSync(archivePath, origBytes);

      await assert.rejects(
        () => service.regionList(),
        (err: unknown) => err instanceof AdvisorError && err.code === "CORRUPT_DATA",
        `${tc.label}: regionList should throw CORRUPT_DATA`
      );

      await assert.rejects(
        () =>
          service.regionEdit({
            expectedRevision: 1,
            target: "region",
            action: "create",
            id: "after-corrupt",
            name: "After Corrupt",
            type: "custom",
            dimension: "minecraft:overworld",
            shape: "cuboid",
            cornerA: { x: 0, y: 60, z: 0 },
            cornerB: { x: 5, y: 65, z: 5 },
          }),
        (err: unknown) => err instanceof AdvisorError && err.code === "CORRUPT_DATA",
        `${tc.label}: regionEdit should throw CORRUPT_DATA`
      );

      assert.equal(
        Buffer.compare(readFileSync(archivePath), origBytes),
        0,
        `${tc.label}: exact original bytes must be preserved`
      );
    }
  });

  it("prunes polygon chunks by block-center footprint [16*cx+0.5..16*cx+15.5] so chunk-aligned [112..128]x[0..16] does not pull unloaded chunk (8,0)", async () => {
    const workspaceDir = createTempWorkspaceDir();
    const mock = new MockDataSource("default");
    const service = new AdvisorService(mock, undefined, { workspaceDir });

    await service.regionEdit({
      expectedRevision: 0,
      target: "region",
      action: "create",
      id: "chunk-7-0-poly",
      name: "Chunk 7,0 Polygon",
      type: "storage",
      dimension: "minecraft:overworld",
      shape: "polygon",
      vertices: [
        { x: 112, z: 0 },
        { x: 128, z: 0 },
        { x: 128, z: 16 },
        { x: 112, z: 16 },
      ],
      minY: 60,
      maxY: 70,
    });

    await service.regionEdit({
      expectedRevision: 1,
      target: "region",
      action: "create",
      id: "chunk-7-0-cuboid",
      name: "Chunk 7,0 Cuboid",
      type: "storage",
      dimension: "minecraft:overworld",
      shape: "cuboid",
      cornerA: { x: 112, y: 60, z: 0 },
      cornerB: { x: 127, y: 70, z: 15 },
    });

    const cuboidInspect = await service.regionInspect({ regionIds: ["chunk-7-0-cuboid"] });
    const polyInspect = await service.regionInspect({ regionIds: ["chunk-7-0-poly"] });

    assert.equal(cuboidInspect.data.coverage.requestedChunks, 1);
    assert.equal(cuboidInspect.data.coverage.unloadedChunks, 0);
    assert.equal(cuboidInspect.data.coverage.completeWithinScope, true);

    assert.equal(polyInspect.data.coverage.requestedChunks, 1);
    assert.equal(polyInspect.data.coverage.unloadedChunks, 0);
    assert.equal(polyInspect.data.coverage.completeWithinScope, true);

    const polyBom = await service.bomCalculate({
      targetItemId: "minecraft:hopper",
      quantity: 1,
      inventoryScope: "regions",
      regionIds: ["chunk-7-0-poly"],
      includePlayer: false,
    });
    assert.equal(polyBom.data.uncertainty?.mode, "exact");
  });

  it("maps mid-scan Bridge IllegalStateException messages to SESSION_EXPIRED in callScanWithMappedErrors", async () => {
    const workspaceDir = createTempWorkspaceDir();
    let injectedScanError: string | null = null;

    const statusPayload = {
      dist: "client",
      running: true,
      version: "1.21.1",
      openToLan: false,
      dataRevision: 1,
      saveFolder: "My Tech World",
      worldSessionId: "bridge-session-1",
      players: [{ name: "Player", uuid: "00000000-0000-0000-0000-000000000001", dim: "minecraft:overworld", x: 100, y: 64, z: 0 }],
      client: { worldLoaded: true },
      bridge: { id: "mineagent", name: "mineagent-bridge", mod: "0.4.0" },
    };

    const knowledgePayload = {
      minecraft: "1.21.1",
      bridgeVersion: "0.4.0",
      mods: [{ id: "minecraft", version: "1.21.1" }, { id: "neoforge", version: "21.1.233" }],
      dimensions: [{ id: "minecraft:overworld", minY: -64, maxY: 319 }],
    };

    const bridgeSource = new AimMcpDataSource({
      bridgeMode: "bridge",
      url: "http://127.0.0.1:38122/mcp",
      token: "tok",
      instancePath: "C:\\nonexistent-challenger-p2",
      fetchFn: async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          id?: number;
          method?: string;
          params?: { name?: string };
        };
        if (body.method === "initialize") {
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: body.id,
              result: {
                protocolVersion: "2025-06-18",
                serverInfo: { name: "mineagent-bridge", version: "0.4.0" },
              },
            }),
            { status: 200, headers: { "mcp-session-id": "challenger-sid" } }
          );
        }
        if (body.method === "notifications/initialized") {
          return new Response("", { status: 202 });
        }
        if (body.method === "tools/list") {
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: body.id,
              result: {
                tools: [
                  { name: "mc_status" },
                  { name: "mc_knowledge" },
                  { name: "mc_inventory" },
                  { name: "mc_scan_nearby" },
                  { name: "mc_scan_region" },
                ],
              },
            }),
            { status: 200 }
          );
        }
        if (body.method === "tools/call") {
          const name = body.params?.name;
          if (name === "mc_status") {
            return new Response(
              JSON.stringify({
                jsonrpc: "2.0",
                id: body.id,
                result: { content: [{ type: "text", text: JSON.stringify(statusPayload) }] },
              }),
              { status: 200 }
            );
          }
          if (name === "mc_knowledge") {
            return new Response(
              JSON.stringify({
                jsonrpc: "2.0",
                id: body.id,
                result: { content: [{ type: "text", text: JSON.stringify(knowledgePayload) }] },
              }),
              { status: 200 }
            );
          }
          if (name === "mc_scan_region" || name === "mc_scan_nearby") {
            return new Response(
              JSON.stringify({
                jsonrpc: "2.0",
                id: body.id,
                result: {
                  isError: true,
                  content: [{ type: "text", text: injectedScanError ?? "unexpected error" }],
                },
              }),
              { status: 200 }
            );
          }
        }
        return new Response("Not Found", { status: 404 });
      },
    });

    const service = new AdvisorService(bridgeSource, undefined, { workspaceDir });
    await service.regionEdit({
      expectedRevision: 0,
      target: "region",
      action: "create",
      id: "r-midscan",
      name: "MidScan",
      dimension: "minecraft:overworld",
      shape: "cuboid",
      cornerA: { x: 96, y: 60, z: -16 },
      cornerB: { x: 111, y: 70, z: -1 },
    });

    const midScanMessages = [
      "dimension changed during region scan; restart scan",
      "target dimension unavailable during region scan; restart scan",
      "world session changed during nearby scan; aborting",
    ];

    for (const msg of midScanMessages) {
      injectedScanError = msg;
      await assert.rejects(
        () => service.regionInspect({ regionIds: ["r-midscan"] }),
        (err: unknown) => err instanceof AdvisorError && err.code === "SESSION_EXPIRED",
        `regionInspect should map "${msg}" to SESSION_EXPIRED`
      );
      await assert.rejects(
        () => service.storageGetInventory({ scope: "nearby" }),
        (err: unknown) => err instanceof AdvisorError && err.code === "SESSION_EXPIRED",
        `storageGetInventory(nearby) should map "${msg}" to SESSION_EXPIRED`
      );
    }
  });
});
