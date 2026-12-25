import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { AdvisorService } from "../src/advisor-service.js";
import { AimMcpDataSource } from "../src/aim-mcp-data-source.js";
import type { ItemStack } from "../src/contracts.js";
import { AdvisorError } from "../src/errors.js";
import { deduplicateNetworkAndContainerSources } from "../src/inventory-scope.js";
import { MockDataSource } from "../src/mock-data-source.js";

function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "mineagent-m11-"));
  return fn(dir).finally(() => rmSync(dir, { recursive: true, force: true }));
}

describe("M11 AE2 Network Inventory, Storage Bus Deduplication & BOM Integration", () => {
  it("reads 64-bit counts, fluids, extended key summaries, and updates omittedScopeReasons in ae2_network / storage_network scope", async () => {
    await withTempDir(async (workspaceDir) => {
      const source = new MockDataSource("default");
      const service = new AdvisorService(source, undefined, { workspaceDir });

      const snap = await service.storageGetInventory({
        scope: "ae2_network",
        networkIds: ["ae2:minecraft:overworld:112,66,-20"],
      });
      assert.equal(snap.data.scope, "ae2_network");
      assert.equal(snap.data.complete, true);
      assert.equal(snap.data.omittedScopes.includes("ae2_network"), false);

      const certus = snap.data.items.find((i) => i.itemId === "ae2:certus_quartz_crystal");
      assert.ok(certus);
      assert.equal(certus.count, 3_000_000_000);
      assert.ok(certus.count > 2_147_483_647);

      assert.equal(snap.data.fluids?.[0]?.fluidId, "minecraft:water");
      assert.equal(snap.data.fluids?.[0]?.amount, 10_000);
      assert.equal(snap.data.otherStacksSummary?.[0]?.keyType, "appmek:chemical");

      // Platform-neutral alias "storage_network" works identically
      const aliasSnap = await service.storageGetInventory({
        scope: "storage_network",
        itemId: "minecraft:iron_ingot",
      });
      assert.equal(aliasSnap.data.items.length, 1);
      assert.equal(aliasSnap.data.items[0]!.count, 160);
    });
  });

  it("performs exact_target_match deduplication for single/double-chest storage buses and flags potential_controller_overlap without blind merging", async () => {
    await withTempDir(async (workspaceDir) => {
      const source = new MockDataSource("default");
      const service = new AdvisorService(source, undefined, { workspaceDir });

      // 1. Exact target match: double chest (101,64,-18 | 102,64,-18) has 16 iron ingots and is targeted by Storage Bus
      const combined = await service.storageGetInventory({
        scope: "nearby",
        includeNetworks: true,
        networkIds: ["ae2:minecraft:overworld:112,66,-20"],
        includePlayer: true,
      });

      assert.ok(combined.data.overlapReport);
      assert.equal(combined.data.overlapReport.hasPotentialControllerOverlap, false);
      assert.equal(combined.data.overlapReport.deduplicatedSources.length, 1);
      assert.equal(combined.data.overlapReport.deduplicatedSources[0]!.reason, "exact_target_match");
      assert.equal(
        combined.data.overlapReport.deduplicatedSources[0]!.sourceId,
        "double_chest:minecraft:overworld:101,64,-18|102,64,-18"
      );

      // Physical iron ingots without double-chest: chest(11) + barrel(7) + player(5) + ME(160) -> 183 (16 in double chest NOT double-counted!)
      const iron = combined.data.items.find((i) => i.itemId === "minecraft:iron_ingot");
      assert.ok(iron);
      assert.equal(iron.count, 183);
      assert.equal(combined.data.omittedScopes.includes("ae2_network"), false);

      // 2. Proxy controller overlap: Storage Bus points to functionalstorage:storage_controller
      source.setNetworkStorageBusProxyMode(true);
      const proxyCombined = await service.storageGetInventory({
        scope: "nearby",
        includeNetworks: true,
      });
      assert.equal(proxyCombined.data.complete, false);
      assert.ok(proxyCombined.data.overlapReport);
      assert.equal(proxyCombined.data.overlapReport.hasPotentialControllerOverlap, true);
      assert.equal(
        proxyCombined.data.overlapReport.potentialOverlaps[0]!.reason,
        "potential_controller_overlap"
      );
      assert.equal(proxyCombined.data.omittedScopes.includes("potential_controller_overlap"), true);

      // BOM must downgrade uncertainty to provisional_partial when potential_controller_overlap is present
      const bomWithProxy = await service.bomCalculate({
        targetItemId: "pack:iron_plate",
        quantity: 20,
        inventoryScope: "nearby",
        includeNetworks: true,
      });
      assert.equal(bomWithProxy.data.inventoryCoverage?.status, "partial");
      assert.equal(bomWithProxy.data.uncertainty?.mode, "provisional_partial");
    });
  });

  it("integrates ae2_network into bomCalculate shared stock pool without double-counting", async () => {
    await withTempDir(async (workspaceDir) => {
      const source = new MockDataSource("default");
      const service = new AdvisorService(source, undefined, { workspaceDir });

      // 1. ME + player exact BOM
      const meOnlyBom = await service.bomCalculate({
        targetItemId: "minecraft:iron_ingot",
        quantity: 200,
        inventoryScope: "ae2_network",
        networkIds: ["ae2:minecraft:overworld:112,66,-20"],
        includePlayer: true,
      });
      const meIronLeaf = meOnlyBom.data.bom.materials.find((m) => m.itemKey === "minecraft:iron_ingot");
      assert.ok(meIronLeaf);
      assert.equal(meIronLeaf.fromInventory, 165); // 160 ME + 5 player
      assert.equal(meIronLeaf.netDeficit, 35);
      assert.equal(meOnlyBom.data.uncertainty?.mode, "exact");

      // 2. ME + nearby + player combined BOM with double-chest deduplication
      const bomRes = await service.bomCalculate({
        targetItemId: "minecraft:iron_ingot",
        quantity: 200,
        inventoryScope: "nearby",
        includeNetworks: true,
        networkIds: ["ae2:minecraft:overworld:112,66,-20"],
        includePlayer: true,
      });
      const ironLeaf = bomRes.data.bom.materials.find((m) => m.itemKey === "minecraft:iron_ingot");
      assert.ok(ironLeaf);
      assert.equal(ironLeaf.fromInventory, 183);
      assert.equal(ironLeaf.netDeficit, 17);
      // Mock nearby scenario intentionally has 1 unloaded direction -> provisional_partial
      assert.equal(bomRes.data.uncertainty?.mode, "provisional_partial");
    });
  });

  it("handles unit-level deduplicateNetworkAndContainerSources cross-dimension guard", () => {
    const dedup = deduplicateNetworkAndContainerSources({
      dimension: "minecraft:the_nether",
      physicalSources: [
        {
          sourceId: "chest:1",
          category: "storage",
          blockId: "minecraft:chest",
          kind: "chest",
          positions: [{ x: 101, y: 64, z: -18 }],
          distance: 2,
          direction: "north",
          items: [{ itemId: "minecraft:iron_ingot", count: 32 }],
        },
      ],
      networks: [
        {
          networkId: "ae2:minecraft:overworld:112,66,-20",
          networkKind: "ae2",
          pivot: { dimension: "minecraft:overworld", x: 112, y: 66, z: -20 },
          energy: {},
          pathing: {},
          summary: {
            nodeCount: 5,
            unloadedNodes: 0,
            driveCount: 1,
            storageBusCount: 1,
            patternProviderCount: 0,
            craftingCpuCount: 0,
          },
          storageBuses: [
            {
              busPos: { dimension: "minecraft:overworld", x: 100, y: 64, z: -18 },
              side: "east",
              online: true,
              targetPos: { dimension: "minecraft:overworld", x: 101, y: 64, z: -18 },
              targetBlockId: "minecraft:chest",
              targetLoaded: true,
              targetIsProxyController: false,
            },
          ],
          discoverySources: ["nearby"],
          partialNetworkVisibility: false,
        },
      ],
    });
    assert.equal(dedup.overlapReport.deduplicatedSources.length, 0);
    assert.equal(dedup.keptPhysicalSources.length, 1);
  });

  it("reads all pages before ME and regional BOM deductions, preserving list pagination and bus deduplication", async () => {
    await withTempDir(async (workspaceDir) => {
      const source = new MockDataSource("default");
      const networkIds = ["ae2:minecraft:overworld:112,66,-20"];
      const items: ItemStack[] = Array.from({ length: 201 }, (_, index) => ({
        itemId: "pack:filler_" + index,
        count: 500 - index,
      }));
      items[50] = { itemId: "pack:iron_plate", count: 350 };
      items[200] = { itemId: "minecraft:iron_ingot", count: 160 };
      const read = source.readNetworkInventory.bind(source);
      const requestedPages: number[] = [];
      let behavior: "complete" | "timeout" | "truncated" | "stale" = "complete";
      source.readNetworkInventory = async (input) => {
        const page = input.page ?? 0;
        const limit = input.limit ?? 50;
        requestedPages.push(page);
        if (page === 1 && behavior === "timeout") throw new AdvisorError("TIMEOUT", "Test timeout");
        const response = await read(input);
        response.data.items = items.slice(page * limit, (page + 1) * limit);
        response.data.pagination = { page, pageSize: limit, totalItems: items.length, hasMorePages: (page + 1) * limit < items.length };
        if (behavior === "truncated") response.data.coverage.truncated = true;
        if (page === 1 && behavior === "stale") response.dataRevision += 1;
        return response;
      };

      const getInventory = source.getInventory.bind(source);
      source.getInventory = async (scope, sessionId, options) => {
        const response = await getInventory(scope, sessionId, options);
        if (response.data.regions) {
          const storage = { category: "storage" as const, distance: 1, direction: "east", kind: "barrel" };
          response.data.regions.sources = [
            { ...storage, sourceId: "bus-barrel", blockId: "minecraft:barrel", positions: [{ x: 101, y: 64, z: -18 }], items: [{ itemId: "minecraft:iron_ingot", count: 32 }] },
            { ...storage, sourceId: "other-barrel", blockId: "minecraft:barrel", positions: [{ x: 104, y: 64, z: -18 }], items: [{ itemId: "minecraft:iron_ingot", count: 16 }] },
          ];
          response.data.regions.playerItems = [{ itemId: "minecraft:iron_ingot", count: 5 }];
        }
        return response;
      };

      const service = new AdvisorService(source, undefined, { workspaceDir });
      await service.regionEdit({
        target: "region", action: "create", expectedRevision: 0, id: "warehouse", name: "Warehouse",
        type: "storage", dimension: "minecraft:overworld", shape: "cuboid",
        cornerA: { x: 96, y: 56, z: -24 }, cornerB: { x: 112, y: 68, z: -8 },
      });

      const list = await service.storageGetInventory({ scope: "ae2_network", networkIds });
      assert.deepEqual(requestedPages, [0]);
      assert.equal(list.data.items.length, 50);
      assert.equal(list.data.network?.pagination.hasMorePages, true);

      const me = { inventoryScope: "ae2_network", networkIds };
      const combined = { regionIds: ["warehouse"], networkIds, includeNetworks: true, includePlayer: true };
      for (const [options, ironCount] of [[me, 160], [{ ...combined, inventoryScope: "regions" }, 181]] as const) {
        requestedPages.length = 0;
        const bom = await service.bomCalculate({ ...options, targetItemId: "minecraft:iron_ingot", quantity: 200 });
        assert.deepEqual(requestedPages, [0, 1]);
        assert.equal(bom.data.bom.materials.find((item) => item.itemKey === "minecraft:iron_ingot")?.fromInventory, ironCount);
        const plates = await service.bomCalculate({ ...options, targetItemId: "pack:iron_plate", quantity: 10 });
        assert.equal(plates.data.bom.steps.length, 0);
      }

      const merged = await service.storageGetInventory({ ...combined, scope: "regions" });
      assert.equal(merged.data.items.find((item) => item.itemId === "minecraft:iron_ingot")?.count, 181);
      assert.equal(merged.data.fluids?.[0]?.amount, 10_000);
      assert.equal(merged.data.network?.pagination.hasMorePages, false);
      assert.equal(merged.data.overlapReport?.deduplicatedSources[0]?.sourceId, "bus-barrel");

      for (const [failure, expectedReason, observed] of [["timeout", /page 2.*TIMEOUT/, 0], ["truncated", /5,?000/, 160]] as const) {
        behavior = failure;
        const bom = await service.bomCalculate({ ...me, targetItemId: "minecraft:iron_ingot", quantity: 200 });
        assert.equal(bom.data.inventoryComplete, false);
        assert.equal(bom.data.uncertainty?.mode, "provisional_partial");
        assert.match(bom.data.inventoryCoverage?.missingScopeSummary ?? "", expectedReason);
        assert.equal(bom.data.bom.materials[0]?.fromInventory, observed);
        assert.equal(bom.data.bom.materials[0]?.netDeficit, null);
      }

      behavior = "stale";
      await assert.rejects(
        service.bomCalculate({ ...me, targetItemId: "minecraft:iron_ingot", quantity: 200 }),
        { code: "SESSION_EXPIRED" }
      );
    });
  });

  it("reads mc_network_inventory via AimMcpDataSource preserving 64-bit countExact", async () => {
    await withTempDir(async (workspaceDir) => {
      const instanceDir = mkdtempSync(join(tmpdir(), "mineagent-m11-inst-"));
      try {
        const fakeFetch: typeof fetch = async (_url, init) => {
          const body = JSON.parse(String(init?.body ?? "{}")) as {
            id?: number;
            method?: string;
            params?: { name?: string };
          };
          if (body.method === "initialize") {
            return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id ?? 1, result: {} }), {
              status: 200,
              headers: { "mcp-session-id": "bridge-m11-sid" },
            });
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
                    { name: "mc_recipe" },
                    { name: "mc_network_list" },
                    { name: "mc_network_inventory" },
                  ],
                },
              }),
              { status: 200 }
            );
          }
          const name = body.params?.name;
          if (name === "mc_status") {
            return new Response(
              JSON.stringify({
                jsonrpc: "2.0",
                id: body.id,
                result: {
                  content: [
                    {
                      type: "text",
                      text: JSON.stringify({
                        dist: "client",
                        running: true,
                        tick: 2000,
                        openToLan: false,
                        dataRevision: 1,
                        world: "minecraft:overworld",
                        worldSessionId: "m11-sess",
                        saveFolder: "ATM10SKY",
                        players: [
                          {
                            name: "Steve",
                            uuid: "00000000-0000-0000-0000-000000000001",
                            dim: "minecraft:overworld",
                            x: 110,
                            y: 66,
                            z: -20,
                          },
                        ],
                        bridge: {
                          id: "mineagent",
                          name: "mineagent-bridge",
                          mod: "0.2.0",
                          dist: "client",
                          storage: { ae2Installed: true, ae2Ready: true, rs2Installed: false, rs2Ready: false },
                        },
                      }),
                    },
                  ],
                },
              }),
              { status: 200 }
            );
          }
          if (name === "mc_knowledge") {
            return new Response(
              JSON.stringify({
                jsonrpc: "2.0",
                id: body.id,
                result: {
                  content: [
                    {
                      type: "text",
                      text: JSON.stringify({
                        minecraft: "1.21.1",
                        bridgeVersion: "0.2.0",
                        mods: [{ id: "neoforge", version: "21.1.265" }, { id: "ae2", version: "19.2.17" }],
                      }),
                    },
                  ],
                },
              }),
              { status: 200 }
            );
          }
          if (name === "mc_network_inventory") {
            return new Response(
              JSON.stringify({
                jsonrpc: "2.0",
                id: body.id,
                result: {
                  content: [
                    {
                      type: "text",
                      text: JSON.stringify({
                        networkKind: "ae2",
                        discoveryMode: "nearby",
                        dataRevision: 1,
                        networks: [
                          {
                            networkId: "ae2:minecraft:overworld:112,66,-20",
                            networkKind: "ae2",
                            pivot: { dimension: "minecraft:overworld", x: 112, y: 66, z: -20 },
                            energy: { powered: true },
                            pathing: { booting: false, controllerState: "CONTROLLER_ONLINE" },
                            summary: {
                              nodeCount: 10,
                              unloadedNodes: 0,
                              driveCount: 1,
                              storageBusCount: 0,
                              patternProviderCount: 0,
                              craftingCpuCount: 0,
                            },
                            storageBuses: [],
                            discoverySources: ["nearby"],
                            partialNetworkVisibility: false,
                          },
                        ],
                        items: [
                          {
                            itemId: "ae2:certus_quartz_crystal",
                            count: 9007199254740992,
                            countExact: "9007199254740993",
                          },
                        ],
                        fluids: [{ fluidId: "minecraft:water", amount: 5000 }],
                        otherStacksSummary: [],
                        pagination: { page: 0, pageSize: 50, totalItems: 1, hasMorePages: false },
                        coverage: {
                          requestedChunks: 1,
                          loadedChunks: 1,
                          unloadedChunks: 0,
                          partialNetworkVisibility: false,
                          truncated: false,
                          snapshotEntryCount: 1,
                          snapshotCap: 5000,
                        },
                        stats: { snapshotMs: 0.5, totalMs: 1.1 },
                      }),
                    },
                  ],
                },
              }),
              { status: 200 }
            );
          }
          throw new Error(`Unexpected tool ${name}`);
        };

        const source = new AimMcpDataSource({
          url: "http://127.0.0.1:38121/mcp",
          instancePath: instanceDir,
          fetchFn: fakeFetch,
          bridgeMode: "bridge",
        });
        const service = new AdvisorService(source, undefined, { workspaceDir });
        const inv = await service.storageGetInventory({ scope: "ae2_network" });
        assert.equal(inv.data.items[0]!.countExact, "9007199254740993");
        assert.equal(inv.data.fluids?.[0]?.amount, 5000);
        assert.equal(inv.data.complete, true);
      } finally {
        rmSync(instanceDir, { recursive: true, force: true });
      }
    });
  });
});
