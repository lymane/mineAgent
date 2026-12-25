import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { AdvisorService } from "../src/advisor-service.js";
import { AimMcpDataSource } from "../src/aim-mcp-data-source.js";
import { MockDataSource } from "../src/mock-data-source.js";
import { analyzePatternGaps } from "../src/pattern-gaps.js";
import type { RecipeRecord } from "../src/contracts.js";

function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "mineagent-m12-"));
  return fn(dir).finally(() => rmSync(dir, { recursive: true, force: true }));
}

describe("M12 Pattern Gap Analysis (PatternGapPlan v1) & Crafting CPU Diagnostics", () => {
  it("lists ME patterns and builds topological PatternGapPlan v1 distinguishing crafting vs processing & unresolved recipes", () => {
    const recipes: RecipeRecord[] = [
      {
        recipeId: "ae2:inscriber/printed_silicon",
        process: "ae2:inscriber",
        machine: "ae2:inscriber",
        inputs: [{ itemId: "ae2:silicon", candidates: ["ae2:silicon"], amount: 1 }],
        outputs: [{ itemId: "ae2:printed_silicon", amount: 1 }],
        source: "runtime:RecipeManager",
      },
      {
        recipeId: "ae2:inscriber/logic_processor",
        process: "ae2:inscriber",
        machine: "ae2:inscriber",
        inputs: [
          { itemId: "ae2:printed_logic_processor", candidates: ["ae2:printed_logic_processor"], amount: 1 },
          { itemId: "minecraft:redstone", candidates: ["minecraft:redstone"], amount: 1 },
          { itemId: "ae2:printed_silicon", candidates: ["ae2:printed_silicon"], amount: 1 },
        ],
        outputs: [{ itemId: "ae2:logic_processor", amount: 1 }],
        source: "runtime:RecipeManager",
      },
      {
        recipeId: "ae2:network/cells/item_storage_components_cell_1k_part",
        process: "minecraft:crafting_shaped",
        inputs: [
          { itemId: "ae2:logic_processor", candidates: ["ae2:logic_processor"], amount: 1 },
          { itemId: "minecraft:redstone", candidates: ["minecraft:redstone"], amount: 4 },
          { itemId: "ae2:certus_quartz_crystal", candidates: ["ae2:certus_quartz_crystal"], amount: 4 },
        ],
        outputs: [{ itemId: "ae2:cell_component_1k", amount: 1 }],
        source: "runtime:RecipeManager",
      },
      {
        recipeId: "ae2:network/cells/item_storage_components_cell_4k_part",
        process: "minecraft:crafting_shaped",
        inputs: [
          { itemId: "ae2:cell_component_1k", candidates: ["ae2:cell_component_1k"], amount: 3 },
          { itemId: "ae2:calculation_processor", candidates: ["ae2:calculation_processor"], amount: 1 },
        ],
        outputs: [{ itemId: "ae2:cell_component_4k", amount: 1 }],
        source: "runtime:RecipeManager",
      },
      {
        recipeId: "extendedae:slicing/broken",
        process: "extendedae:crystal_fixer",
        inputs: [],
        outputs: [{ itemId: "ae2:calculation_processor", amount: 1 }],
        source: "runtime:RecipeManager",
        incomplete: true,
      },
    ];

    const plan = analyzePatternGaps({
      networkId: "ae2:minecraft:overworld:112,66,-20",
      networkKind: "ae2",
      targetItemId: "ae2:cell_component_4k",
      quantity: 1,
      recipes,
      existingPatterns: [
        {
          networkId: "ae2:minecraft:overworld:112,66,-20",
          patternKind: "processing",
          primaryOutputKey: "ae2:logic_processor",
          inputs: [{ kind: "item", itemId: "ae2:printed_silicon", count: 1 }],
          outputs: [{ kind: "item", itemId: "ae2:logic_processor", count: 1 }],
          providerPos: { dimension: "minecraft:overworld", x: 118, y: 67, z: -25 },
          priority: 0,
          blockingMode: true,
          targets: [],
        },
      ],
      duplicatePatterns: [],
      networkInventory: [{ itemId: "minecraft:redstone", count: 42 }],
      verifyExistingChain: true,
      extractUnresolved: (bom) =>
        bom.pendingConfirmation
          .filter((w) => w.startsWith("unparsed:"))
          .map((w) => ({
            itemKey: "ae2:calculation_processor",
            recipeId: w.slice("unparsed:".length),
            reason: "unparsed_recipe" as const,
            verificationSteps: ["Check in JEI"],
          })),
    });

    assert.equal(plan.schemaVersion, 1);
    assert.equal(plan.coveredByExistingPatterns.length, 1);
    assert.equal(plan.coveredByExistingPatterns[0]!.itemKey, "ae2:logic_processor");

    // verifyExistingChain=true caught missing upstream printed_silicon processing pattern + 1k/4k crafting patterns!
    assert.equal(plan.missingPatterns.length, 3);
    assert.equal(plan.missingPatterns[0]!.patternKind, "processing");
    assert.equal(plan.missingPatterns[0]!.outputs[0]!.itemId, "ae2:printed_silicon");
    assert.equal(plan.missingPatterns[1]!.patternKind, "crafting");
    assert.equal(plan.missingPatterns[1]!.outputs[0]!.itemId, "ae2:cell_component_1k");
    assert.equal(plan.missingPatterns[2]!.patternKind, "crafting");
    assert.equal(plan.missingPatterns[2]!.outputs[0]!.itemId, "ae2:cell_component_4k");

    assert.equal(plan.unresolvedRecipes.length, 1);
    assert.equal(plan.unresolvedRecipes[0]!.recipeId, "extendedae:slicing/broken");
    const redstone = plan.baseMaterials.find((m) => m.itemKey === "minecraft:redstone");
    assert.equal(redstone?.inNetwork, 42);
  });

  it("supports storage_network_patterns (list & analyze_gaps) and storage_network_jobs via AdvisorService", async () => {
    await withTempDir(async (workspaceDir) => {
      const source = new MockDataSource("default");
      const service = new AdvisorService(source, undefined, { workspaceDir });

      const patList = await service.storageNetworkPatterns({ action: "list" });
      assert.equal(patList.data.action, "list");
      assert.equal(patList.data.list?.patterns.length, 2);

      const gapRes = await service.storageNetworkPatterns({
        action: "analyze_gaps",
        targetItemId: "pack:iron_gear",
        quantity: 2,
      });
      assert.equal(gapRes.data.action, "analyze_gaps");
      assert.equal(gapRes.data.gapPlan?.schemaVersion, 1);
      // pack:iron_plate is already covered by existing crafting pattern in MockDataSource!
      assert.equal(
        gapRes.data.gapPlan?.coveredByExistingPatterns.some((c) => c.itemKey === "pack:iron_plate"),
        true
      );
      assert.equal(
        gapRes.data.gapPlan?.missingPatterns.some((m) => m.outputs[0]!.itemId === "pack:iron_gear"),
        true
      );

      const jobs = await service.storageNetworkJobs({});
      assert.equal(jobs.data.cpus.length, 2);
      assert.equal(jobs.data.cpus[0]!.busy, true);
      assert.equal(jobs.data.cpus[0]!.stalledSeconds, 192.0);
      assert.equal(jobs.data.cpus[0]!.waitingFor[0]!.itemId, "ae2:logic_processor");
      assert.equal(jobs.data.suspectPositions[0]!.x, 118);

      // M11.4 respectNetworkPatterns annotates steps covered by ME patterns
      const bomWithPatterns = await service.bomCalculate({
        targetItemId: "pack:iron_gear",
        quantity: 2,
        inventoryScope: "ae2_network",
        respectNetworkPatterns: true,
      });
      const plateStep = bomWithPatterns.data.bom.steps.find((s) => s.outputKey === "pack:iron_plate");
      const gearStep = bomWithPatterns.data.bom.steps.find((s) => s.outputKey === "pack:iron_gear");
      assert.equal(plateStep?.craftableInNetwork, true);
      assert.equal(plateStep?.patternCount, 1);
      assert.equal(gearStep?.craftableInNetwork, false);
      assert.equal(gearStep?.patternCount, 0);
    });
  });

  it("reads mc_network_patterns and mc_network_jobs via AimMcpDataSource", async () => {
    await withTempDir(async (workspaceDir) => {
      const instanceDir = mkdtempSync(join(tmpdir(), "mineagent-m12-inst-"));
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
              headers: { "mcp-session-id": "bridge-m12-sid" },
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
                    { name: "mc_recipe" },
                    { name: "mc_network_list" },
                    { name: "mc_network_patterns" },
                    { name: "mc_network_jobs" },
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
                        tick: 3000,
                        openToLan: false,
                        dataRevision: 1,
                        world: "minecraft:overworld",
                        worldSessionId: "m12-sess",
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
          if (name === "mc_network_jobs") {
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
                        cpus: [
                          {
                            networkId: "ae2:minecraft:overworld:112,66,-20",
                            cpuIndex: 1,
                            name: "CPU-B",
                            availableStorage: 16384,
                            coProcessors: 1,
                            selectionMode: "ANY",
                            busy: true,
                            job: null,
                            cantStoreItems: true,
                            suspended: false,
                            stalledSeconds: 45,
                            waitingFor: [],
                            pendingOutputs: [],
                          },
                        ],
                        suspectPositions: [],
                        coverage: {
                          requestedChunks: 1,
                          loadedChunks: 1,
                          unloadedChunks: 0,
                          partialNetworkVisibility: false,
                        },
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
        const profile = await service.packGetProfile();
        assert.equal(profile.data.capabilities.includes("storage.patterns"), true);
        assert.equal(profile.data.capabilities.includes("storage.crafting_jobs"), true);

        const jobs = await service.storageNetworkJobs({});
        assert.equal(jobs.data.cpus[0]!.cantStoreItems, true);
      } finally {
        rmSync(instanceDir, { recursive: true, force: true });
      }
    });
  });
});
