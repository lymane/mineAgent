import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { AdvisorService } from "../src/advisor-service.js";
import { analyzePatternGaps } from "../src/pattern-gaps.js";
import { AimMcpDataSource } from "../src/aim-mcp-data-source.js";
import { calculateBom } from "../src/bom.js";
import {
  LOCAL_ARCHIVE_TOOL_NAMES,
  READ_ONLY_TOOL_NAMES,
  type GameDataSource,
  type RecipeRecord,
} from "../src/contracts.js";
import { AdvisorError } from "../src/errors.js";
import { createMcpServer } from "../src/mcp-server.js";
import { MockDataSource } from "../src/mock-data-source.js";

const tempDirs: string[] = [];

function createTempDir(prefix = "mineagent-v04-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function readRepoText(relPathFromRepoRoot: string): string {
  return readFileSync(new URL(`../../../${relPathFromRepoRoot}`, import.meta.url), "utf8");
}

function makeStubBridgeFetch(opts: {
  tools?: Array<{ name: string }>;
  openToLan?: () => boolean;
  dataRevision?: () => number;
  worldSessionId?: () => string;
  allowCommands?: boolean;
  onHighlight?: (args: Record<string, unknown>) => { isError?: boolean; payload: unknown };
  onRecipe?: (args: Record<string, unknown>) => string;
  onInspectBlock?: (args: Record<string, unknown>) => unknown;
  onQuests?: (args: Record<string, unknown>) => string;
  onScanNearby?: (args: Record<string, unknown>) => unknown;
  onScanRegion?: (args: Record<string, unknown>) => unknown;
  onRunCommand?: (args: Record<string, unknown>) => { isError?: boolean; payload: unknown };
}): typeof fetch {
  const tools = opts.tools ?? [
    { name: "mc_status" },
    { name: "mc_knowledge" },
    { name: "mc_inventory" },
    { name: "mc_recipe" },
    { name: "mc_inspect_block" },
    { name: "mc_quests" },
    { name: "mc_scan_nearby" },
    { name: "mc_scan_region" },
    { name: "mc_highlight" },
    { name: "mc_run_command" },
  ];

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
            serverInfo: { name: "mineagent-bridge", version: "0.4.0" },
          },
        }),
        { status: 200, headers: { "mcp-session-id": "v04-mcp-sid" } }
      );
    }
    if (body.method === "notifications/initialized") {
      return new Response("", { status: 202 });
    }
    if (body.method === "tools/list") {
      return new Response(
        JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { tools } }),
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
            result: {
              content: [
                {
                  type: "text",
                  text: JSON.stringify({
                    dist: "client",
                    running: true,
                    version: "1.21.1",
                    playerCount: 1,
                    openToLan: opts.openToLan ? opts.openToLan() : false,
                    dataRevision: opts.dataRevision ? opts.dataRevision() : 1,
                    world: "minecraft:overworld",
                    worldSessionId: opts.worldSessionId ? opts.worldSessionId() : "v04-world-session-1",
                    saveFolder: "V04VerifyWorld",
                    players: [
                      {
                        name: "PlayerA",
                        uuid: "00000000-0000-0000-0000-000000000001",
                        dim: "minecraft:overworld",
                        x: 100,
                        y: 64,
                        z: -18,
                      },
                    ],
                    client: {
                      worldLoaded: true,
                      screen: null,
                      lookingAt: { blockId: "minecraft:lever", x: 107, y: 64, z: -18, face: "north" },
                    },
                    bridge: {
                      id: "mineagent",
                      name: "mineagent-bridge",
                      mod: "0.4.0",
                      port: 38122,
                      dist: "client",
                      allowCommands: opts.allowCommands ?? true,
                      allowWrite: false,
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
                    bridgeVersion: "0.4.0",
                    mods: [
                      { id: "neoforge", version: "21.1.265" },
                      { id: "ftbquests", version: "2101.1.30" },
                      { id: "sophisticatedbackpacks", version: "3.21.0" },
                    ],
                    dimensions: [{ id: "minecraft:overworld", minY: -64, maxY: 319 }],
                  }),
                },
              ],
            },
          }),
          { status: 200 }
        );
      }

      if (name === "mc_inventory") {
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              content: [
                {
                  type: "text",
                  text: ["player=PlayerA selected=0", 'slot0: minecraft:iron_ingot x5 ("Iron Ingot")'].join(
                    "\n"
                  ),
                },
              ],
            },
          }),
          { status: 200 }
        );
      }

      if (name === "mc_highlight" && opts.onHighlight) {
        const res = opts.onHighlight(args);
        const text = typeof res.payload === "string" ? res.payload : JSON.stringify(res.payload);
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              ...(res.isError ? { isError: true } : {}),
              content: [{ type: "text", text }],
            },
          }),
          { status: 200 }
        );
      }

      if (name === "mc_recipe" && opts.onRecipe) {
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: { content: [{ type: "text", text: opts.onRecipe(args) }] },
          }),
          { status: 200 }
        );
      }

      if (name === "mc_inspect_block" && opts.onInspectBlock) {
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: { content: [{ type: "text", text: JSON.stringify(opts.onInspectBlock(args)) }] },
          }),
          { status: 200 }
        );
      }

      if (name === "mc_quests" && opts.onQuests) {
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: { content: [{ type: "text", text: opts.onQuests(args) }] },
          }),
          { status: 200 }
        );
      }

      if (name === "mc_scan_nearby" && opts.onScanNearby) {
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: { content: [{ type: "text", text: JSON.stringify(opts.onScanNearby(args)) }] },
          }),
          { status: 200 }
        );
      }

      if (name === "mc_scan_region" && opts.onScanRegion) {
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: { content: [{ type: "text", text: JSON.stringify(opts.onScanRegion(args)) }] },
          }),
          { status: 200 }
        );
      }

      if (name === "mc_run_command" && opts.onRunCommand) {
        const res = opts.onRunCommand(args);
        const text = typeof res.payload === "string" ? res.payload : JSON.stringify(res.payload);
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              ...(res.isError ? { isError: true } : {}),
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

async function withMcpClient(
  service: AdvisorService,
  options: { enableClientUiTools?: boolean; enableCommandTools?: boolean },
  fn: (client: Client) => Promise<void>
): Promise<void> {
  const server = createMcpServer(service, options);
  const client = new Client({ name: "v04-test-client", version: "0.4.0" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st), client.connect(ct)]);
  try {
    await fn(client);
  } finally {
    await Promise.all([client.close(), server.close()]);
  }
}

type CallToolReturn = Awaited<ReturnType<Client["callTool"]>>;

function isToolError(res: CallToolReturn): boolean {
  return "isError" in res && res.isError === true;
}

function parseToolJson(res: CallToolReturn): Record<string, unknown> {
  assert.ok("content" in res && Array.isArray(res.content));
  const first = res.content[0];
  assert.ok(first && first.type === "text");
  return JSON.parse(first.text) as Record<string, unknown>;
}

describe("#36 ui_highlight seeThrough & render pipeline contract", () => {
  it("defaults seeThrough=true, preserves false, and rejects non-boolean values", async () => {
    const mock = new MockDataSource("default");
    const service = new AdvisorService(mock, undefined, { enableClientUiTools: true });

    const defaultRes = await service.uiHighlight({
      action: "highlight",
      dimension: "minecraft:overworld",
      positions: [{ x: 101, y: 64, z: -18 }],
    });
    assert.equal(defaultRes.data.ok, true);
    assert.equal(defaultRes.data.seeThrough, true);

    const falseRes = await service.uiHighlight({
      action: "highlight",
      dimension: "minecraft:overworld",
      positions: [{ x: 101, y: 64, z: -18 }],
      seeThrough: false,
    });
    assert.equal(falseRes.data.ok, true);
    assert.equal(falseRes.data.seeThrough, false);

    for (const badSeeThrough of ["true", 1, null]) {
      await assert.rejects(
        () =>
          service.uiHighlight({
            action: "highlight",
            dimension: "minecraft:overworld",
            positions: [{ x: 101, y: 64, z: -18 }],
            seeThrough: badSeeThrough as unknown as boolean,
          }),
        (err: unknown) => err instanceof AdvisorError && err.code === "INVALID_ARGUMENT"
      );
    }
  });

  it("forwards seeThrough through AimMcpDataSource and exposes boolean schema in MCP ui_highlight", async () => {
    const seenArgs: Array<Record<string, unknown>> = [];
    const source = new AimMcpDataSource({
      bridgeMode: "bridge",
      url: "http://127.0.0.1:38122/mcp",
      token: "tok",
      instancePath: "C:\\nonexistent-v04-36",
      fetchFn: makeStubBridgeFetch({
        onHighlight: (args) => {
          seenArgs.push(args);
          return {
            payload: {
              ok: true,
              action: "highlight",
              active: true,
              dimension: args.dimension,
              positions: args.positions,
              durationSeconds: args.durationSeconds ?? 15,
              expiresAt: "2026-12-25T02:00:00.000Z",
              label: args.label ?? null,
              color: args.color ?? "#38BDF8",
              seeThrough: args.seeThrough ?? true,
              reason: null,
              note: null,
            },
          };
        },
      }),
    });
    const service = new AdvisorService(source, undefined, { enableClientUiTools: true });

    await withMcpClient(service, { enableClientUiTools: true }, async (client) => {
      const { tools } = await client.listTools();
      const highlightTool = tools.find((t) => t.name === "ui_highlight");
      assert.ok(highlightTool);
      const seeThroughProp = (highlightTool.inputSchema.properties ?? {})["seeThrough"] as
        | { type?: string; description?: string }
        | undefined;
      assert.equal(seeThroughProp?.type, "boolean");
      assert.ok(seeThroughProp?.description && seeThroughProp.description.length > 0);

      const resDefault = await client.callTool({
        name: "ui_highlight",
        arguments: {
          action: "highlight",
          dimension: "minecraft:overworld",
          positions: [{ x: 101, y: 64, z: -18 }],
        },
      });
      assert.equal(isToolError(resDefault), false);
      assert.equal((parseToolJson(resDefault).data as { seeThrough?: boolean }).seeThrough, true);

      const resFalse = await client.callTool({
        name: "ui_highlight",
        arguments: {
          action: "highlight",
          dimension: "minecraft:overworld",
          positions: [{ x: 101, y: 64, z: -18 }],
          seeThrough: false,
        },
      });
      assert.equal(isToolError(resFalse), false);
      assert.equal((parseToolJson(resFalse).data as { seeThrough?: boolean }).seeThrough, false);
    });

    assert.equal(seenArgs[0]?.seeThrough, true);
    assert.equal(seenArgs[1]?.seeThrough, false);
  });

  it("ClientHighlightRenderer defines NO_DEPTH_TEST SEE_THROUGH_LINES, flushes endBatch before RenderType.lines(), and omits ITEM_ENTITY_TARGET", () => {
    const rendererSrc = readRepoText(
      "bridge-mod/src/main/java/dev/mineagent/bridge/client/ClientHighlightRenderer.java"
    );
    assert.match(rendererSrc, /SEE_THROUGH_LINES\s*=\s*create\(/);
    assert.match(rendererSrc, /\.setDepthTestState\(NO_DEPTH_TEST\)/);
    const compositeMatch = /CompositeState\.builder\(\)([\s\S]*?)\.createCompositeState\(false\)/.exec(rendererSrc);
    assert.ok(compositeMatch?.[1]);
    assert.equal(compositeMatch[1].includes("ITEM_ENTITY_TARGET"), false);

    const endSeeThroughIdx = rendererSrc.indexOf("bufferSource.endBatch(seeThroughType);");
    const getForegroundIdx = rendererSrc.indexOf("bufferSource.getBuffer(RenderType.lines());");
    assert.ok(endSeeThroughIdx > 0 && getForegroundIdx > endSeeThroughIdx);
  });
});

describe("#37 /reload ui_highlight error mapping & Bridge contract", () => {
  it("allows /reload command calls to outlast the normal Bridge RPC timeout", async () => {
    const source = new AimMcpDataSource({
      bridgeMode: "bridge", url: "http://127.0.0.1:38122/mcp", token: "tok",
      instancePath: "C:\\nonexistent-reload-timeout", timeoutMs: 10, commandTimeoutMs: 100,
      fetchFn: async (_input, init) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as { method?: string; params?: { name?: string } };
        if (body.method === "tools/call" && body.params?.name === "mc_run_command") {
          await new Promise((resolve) => setTimeout(resolve, 30));
        }
        return makeStubBridgeFetch({ onRunCommand: () => ({ payload: {
          executed: true, requiresConfirmation: false, tier: "safe_whitelist", normalizedCommand: "/reload",
          rootCommand: "reload", success: true, returnValue: 1, output: ["Reloading!"],
          dataRevisionAfter: 1, message: "Executed /reload.",
        } }) })(_input, init);
      },
    });
    const result = await source.runCommand({ command: "/reload" });
    assert.equal(result.data.executed, true);
    const cmdToolsSrc = readRepoText("bridge-mod/src/main/java/dev/mineagent/bridge/CommandTools.java");
    assert.match(cmdToolsSrc, /RELOAD_COMMAND_TIMEOUT_MS\s*=\s*110_000L/);
    assert.match(cmdToolsSrc, /\},\s*timeoutMs\);/);
  });

  it("maps timeout, open-to-LAN, and session-expired errors without leaking highlight failed: null", async () => {
    let mode: "timeout" | "lan" | "session" | "null_msg" = "timeout";
    const source = new AimMcpDataSource({
      bridgeMode: "bridge",
      url: "http://127.0.0.1:38122/mcp",
      token: "tok",
      instancePath: "C:\\nonexistent-v04-37",
      fetchFn: makeStubBridgeFetch({
        onHighlight: () => {
          if (mode === "timeout") {
            return {
              isError: true,
              payload: "highlight timed out waiting for Minecraft thread",
            };
          }
          if (mode === "lan") {
            return {
              isError: true,
              payload: "world is open to LAN; MineAgent highlight is disabled outside private singleplayer",
            };
          }
          if (mode === "session") {
            return {
              isError: true,
              payload: "world session changed during highlight",
            };
          }
          return {
            isError: true,
            payload: "highlight failed: TimeoutException",
          };
        },
      }),
    });

    const req = {
      action: "highlight" as const,
      dimension: "minecraft:overworld",
      positions: [{ x: 101, y: 64, z: -18 }],
    };

    mode = "timeout";
    await assert.rejects(
      () => source.highlightBlocks(req),
      (err: unknown) =>
        err instanceof AdvisorError &&
        err.code === "TIMEOUT" &&
        !err.message.includes("highlight failed: null")
    );

    mode = "lan";
    await assert.rejects(
      () => source.highlightBlocks(req),
      (err: unknown) => err instanceof AdvisorError && err.code === "NOT_SINGLEPLAYER"
    );

    mode = "session";
    await assert.rejects(
      () => source.highlightBlocks(req),
      (err: unknown) => err instanceof AdvisorError && err.code === "SESSION_EXPIRED"
    );

    mode = "null_msg";
    await assert.rejects(
      () => source.highlightBlocks(req),
      (err: unknown) =>
        err instanceof AdvisorError &&
        err.code === "CAPABILITY_UNAVAILABLE" &&
        !err.message.includes("highlight failed: null")
    );

    const apiImplSrc = readRepoText(
      "bridge-mod/src/main/java/dev/mineagent/bridge/client/ClientApiImpl.java"
    );
    assert.match(apiImplSrc, /GameBridge\.onServer\(/);
    assert.match(apiImplSrc, /cause instanceof TimeoutException/);
    assert.equal(apiImplSrc.includes('"highlight failed: " + e.getMessage()'), false);

    const rendererSrc = readRepoText(
      "bridge-mod/src/main/java/dev/mineagent/bridge/client/ClientHighlightRenderer.java"
    );
    assert.match(rendererSrc, /AtomicReference<HighlightState>\s+ACTIVE_STATE/);
    assert.match(rendererSrc, /ACTIVE_STATE\.compareAndSet\(/);
  });
});

describe("#38 BOM recursive recipe detour & 25-item BFS prioritization", () => {
  const atmRecipes: RecipeRecord[] = [
    // Detour recipes placed FIRST before vanilla recipes
    {
      recipeId: "exdeorum:compressed_cobblestone_1x",
      process: "minecraft:crafting_shaped",
      inputs: [{ itemId: "minecraft:cobblestone", candidates: ["minecraft:cobblestone"], amount: 9 }],
      outputs: [{ itemId: "exdeorum:compressed_cobblestone", amount: 1 }],
      source: "runtime:RecipeManager",
    },
    {
      recipeId: "exdeorum:cobblestone_from_compressed_cobblestone",
      process: "minecraft:crafting_shapeless",
      inputs: [
        {
          itemId: "exdeorum:compressed_cobblestone",
          candidates: ["exdeorum:compressed_cobblestone"],
          amount: 1,
        },
      ],
      outputs: [{ itemId: "minecraft:cobblestone", amount: 9 }],
      source: "runtime:RecipeManager",
    },
    {
      recipeId: "minecraft:iron_ingot_from_smelting_deepslate_iron_ore",
      process: "minecraft:smelting",
      inputs: [
        {
          itemId: "minecraft:deepslate_iron_ore",
          candidates: ["minecraft:deepslate_iron_ore"],
          amount: 1,
        },
      ],
      outputs: [{ itemId: "minecraft:iron_ingot", amount: 1 }],
      source: "runtime:RecipeManager",
    },
    {
      recipeId: "minecraft:redstone_from_smelting_deepslate_redstone_ore",
      process: "minecraft:smelting",
      inputs: [
        {
          itemId: "minecraft:deepslate_redstone_ore",
          candidates: ["minecraft:deepslate_redstone_ore"],
          amount: 1,
        },
      ],
      outputs: [{ itemId: "minecraft:redstone", amount: 1 }],
      source: "runtime:RecipeManager",
    },
    {
      recipeId: "occultism:miner/ores/deepslate_iron_ore",
      process: "occultism:miner",
      inputs: [
        {
          itemId: "occultism:miner_foliot_unspecialized",
          candidates: ["occultism:miner_foliot_unspecialized"],
          amount: 1,
          catalyst: true,
        },
      ],
      outputs: [{ itemId: "minecraft:deepslate_iron_ore", amount: 1 }],
      source: "runtime:RecipeManager",
    },
    {
      recipeId: "occultism:miner/ores/deepslate_redstone_ore",
      process: "occultism:miner",
      inputs: [
        {
          itemId: "occultism:miner_foliot_unspecialized",
          candidates: ["occultism:miner_foliot_unspecialized"],
          amount: 1,
          catalyst: true,
        },
      ],
      outputs: [{ itemId: "minecraft:deepslate_redstone_ore", amount: 1 }],
      source: "runtime:RecipeManager",
    },
    {
      recipeId: "occultism:miner/ores/iron_ingot_direct",
      process: "occultism:miner",
      inputs: [
        {
          itemId: "occultism:miner_foliot_unspecialized",
          candidates: ["occultism:miner_foliot_unspecialized"],
          amount: 1,
        },
      ],
      outputs: [{ itemId: "minecraft:iron_ingot", amount: 1 }],
      source: "runtime:RecipeManager",
    },
    // Standard vanilla / raw_iron recipes
    {
      recipeId: "minecraft:dispenser",
      process: "minecraft:crafting_shaped",
      inputs: [
        { itemId: "minecraft:cobblestone", candidates: ["minecraft:cobblestone"], amount: 7 },
        { itemId: "minecraft:bow", candidates: ["minecraft:bow"], amount: 1 },
        { itemId: "minecraft:redstone", candidates: ["minecraft:redstone"], amount: 1 },
      ],
      outputs: [{ itemId: "minecraft:dispenser", amount: 1 }],
      source: "runtime:RecipeManager",
    },
    {
      recipeId: "minecraft:bow",
      process: "minecraft:crafting_shaped",
      inputs: [
        { itemId: "minecraft:stick", candidates: ["minecraft:stick"], amount: 3 },
        { itemId: "minecraft:string", candidates: ["minecraft:string"], amount: 3 },
      ],
      outputs: [{ itemId: "minecraft:bow", amount: 1 }],
      source: "runtime:RecipeManager",
    },
    {
      recipeId: "minecraft:hopper",
      process: "minecraft:crafting_shaped",
      inputs: [
        { itemId: "minecraft:iron_ingot", candidates: ["minecraft:iron_ingot"], amount: 5 },
        { itemId: "minecraft:chest", candidates: ["minecraft:chest"], amount: 1 },
      ],
      outputs: [{ itemId: "minecraft:hopper", amount: 1 }],
      source: "runtime:RecipeManager",
    },
    {
      recipeId: "minecraft:chest",
      process: "minecraft:crafting_shaped",
      inputs: [{ itemId: "minecraft:oak_planks", candidates: ["minecraft:oak_planks"], amount: 8 }],
      outputs: [{ itemId: "minecraft:chest", amount: 1 }],
      source: "runtime:RecipeManager",
    },
    {
      recipeId: "minecraft:oak_planks",
      process: "minecraft:crafting_shapeless",
      inputs: [{ itemId: "minecraft:oak_log", candidates: ["minecraft:oak_log"], amount: 1 }],
      outputs: [{ itemId: "minecraft:oak_planks", amount: 4 }],
      source: "runtime:RecipeManager",
    },
    {
      recipeId: "minecraft:iron_ingot_from_smelting_raw_iron",
      process: "minecraft:smelting",
      inputs: [{ itemId: "minecraft:raw_iron", candidates: ["minecraft:raw_iron"], amount: 1 }],
      outputs: [{ itemId: "minecraft:iron_ingot", amount: 1 }],
      source: "runtime:RecipeManager",
    },
  ];

  it("calculateBom avoids compressed_cobblestone, deepslate_*_ore, and miner_foliot_unspecialized for dispenser(2) and hopper(8)", () => {
    const dispenserBom = calculateBom({
      targetItemId: "minecraft:dispenser",
      quantity: 2,
      recipes: atmRecipes,
      inventory: [],
    });
    const dispenserRecipeIds = dispenserBom.steps.map((s) => s.recipeId);
    assert.deepEqual(dispenserRecipeIds, ["minecraft:dispenser", "minecraft:bow"]);
    assert.equal(dispenserBom.catalysts.includes("occultism:miner_foliot_unspecialized"), false);
    const dispenserMaterials = new Map(dispenserBom.materials.map((m) => [m.itemKey, m]));
    assert.equal(dispenserMaterials.get("minecraft:cobblestone")?.grossRequired, 14);
    assert.equal(dispenserMaterials.get("minecraft:redstone")?.grossRequired, 2);
    assert.equal(dispenserMaterials.get("minecraft:stick")?.grossRequired, 6);
    assert.equal(dispenserMaterials.get("minecraft:string")?.grossRequired, 6);
    assert.equal(dispenserMaterials.has("exdeorum:compressed_cobblestone"), false);
    assert.equal(dispenserMaterials.has("minecraft:deepslate_redstone_ore"), false);

    const hopperBom = calculateBom({
      targetItemId: "minecraft:hopper",
      quantity: 8,
      recipes: atmRecipes,
      inventory: [],
    });
    const hopperRecipeIds = hopperBom.steps.map((s) => s.recipeId);
    assert.equal(hopperRecipeIds.includes("minecraft:hopper"), true);
    assert.equal(hopperRecipeIds.includes("minecraft:chest"), true);
    assert.equal(hopperRecipeIds.includes("minecraft:oak_planks"), true);
    assert.equal(hopperRecipeIds.includes("minecraft:iron_ingot_from_smelting_raw_iron"), true);
    assert.equal(hopperRecipeIds.includes("minecraft:iron_ingot_from_smelting_deepslate_iron_ore"), false);
    assert.equal(hopperBom.catalysts.includes("occultism:miner_foliot_unspecialized"), false);
    const hopperMaterials = new Map(hopperBom.materials.map((m) => [m.itemKey, m]));
    assert.equal(hopperMaterials.get("minecraft:raw_iron")?.grossRequired, 40);
    assert.equal(hopperMaterials.get("minecraft:oak_log")?.grossRequired, 16);
    assert.equal(hopperMaterials.has("minecraft:deepslate_iron_ore"), false);
  });

  it("ranks ATM10SKY bolted iron conversion behind raw iron and preserves explicit preference", () => {
    const recipes = [...atmRecipes,
      { recipeId: "chisel_chipped_integration:convert/iron_metal_to_ingot", process: "minecraft:crafting", inputs: [{ itemId: "chisel_chipped_integration:metal_iron_bolted", candidates: ["chisel_chipped_integration:metal_iron_bolted"], amount: 2 }], outputs: [{ itemId: "minecraft:iron_ingot", amount: 1 }], source: "runtime:RecipeManager" as const },
      { recipeId: "minecraft:iron_block_to_ingots", process: "minecraft:crafting", inputs: [{ itemId: "minecraft:iron_block", candidates: ["minecraft:iron_block"], amount: 1 }], outputs: [{ itemId: "minecraft:iron_ingot", amount: 9 }], source: "runtime:RecipeManager" as const },
    ];
    const defaults = calculateBom({ targetItemId: "minecraft:hopper", quantity: 2, recipes, inventory: [] });
    assert.ok(!defaults.materials.some((m) => m.itemKey === "chisel_chipped_integration:metal_iron_bolted"));
    const explicit = calculateBom({ targetItemId: "minecraft:hopper", quantity: 2, recipes, inventory: [], preferredRecipes: { "minecraft:iron_ingot": "chisel_chipped_integration:convert/iron_metal_to_ingot" } });
    assert.ok(explicit.materials.some((m) => m.itemKey === "chisel_chipped_integration:metal_iron_bolted"));
  });

  it("ATM10 Sky realistic dispenser(2) & hopper(8) + analyze_gaps avoid excessive_utilities, hemp_fiber, chisel, hostilenetworks, and occultism detours", () => {
    const fullAtmRecipes: RecipeRecord[] = [
      // Detours placed intentionally FIRST
      {
        recipeId: "excessive_utilities:cobblestone_from_compressed",
        process: "minecraft:crafting_shapeless",
        inputs: [{ itemId: "excessive_utilities:compressed_cobblestone", candidates: ["excessive_utilities:compressed_cobblestone"], amount: 1 }],
        outputs: [{ itemId: "minecraft:cobblestone", amount: 9 }],
        source: "runtime:RecipeManager",
      },
      {
        recipeId: "excessive_utilities:compressed_cobblestone",
        process: "minecraft:crafting_shaped",
        inputs: [{ itemId: "minecraft:cobblestone", candidates: ["minecraft:cobblestone"], amount: 9 }],
        outputs: [{ itemId: "excessive_utilities:compressed_cobblestone", amount: 1 }],
        source: "runtime:RecipeManager",
      },
      {
        recipeId: "immersiveengineering:crafting/string",
        process: "minecraft:crafting_shaped",
        inputs: [{ itemId: "immersiveengineering:hemp_fiber", candidates: ["immersiveengineering:hemp_fiber"], amount: 3 }],
        outputs: [{ itemId: "minecraft:string", amount: 1 }],
        source: "runtime:RecipeManager",
      },
      {
        recipeId: "chisel_chipped_integration:convert/redstone_gem_to_dust",
        process: "minecraft:crafting_shapeless",
        inputs: [{ itemId: "chisel_chipped_integration:gem_redstone_arrayed_bricks", candidates: ["chisel_chipped_integration:gem_redstone_arrayed_bricks"], amount: 1 }],
        outputs: [{ itemId: "minecraft:redstone", amount: 9 }],
        source: "runtime:RecipeManager",
      },
      {
        recipeId: "minecraft:redstone",
        process: "minecraft:crafting_shapeless",
        inputs: [{ itemId: "minecraft:redstone_block", candidates: ["minecraft:redstone_block"], amount: 1 }],
        outputs: [{ itemId: "minecraft:redstone", amount: 9 }],
        source: "runtime:RecipeManager",
      },
      {
        recipeId: "minecraft:redstone_from_smelting_redstone_ore",
        process: "minecraft:smelting",
        inputs: [{ itemId: "minecraft:redstone_ore", candidates: ["minecraft:redstone_ore"], amount: 1 }],
        outputs: [{ itemId: "minecraft:redstone", amount: 1 }],
        source: "runtime:RecipeManager",
      },
      {
        recipeId: "hostilenetworks:loot_fabricator/redstone",
        process: "hostilenetworks:loot_fabricator",
        inputs: [{ itemId: "hostilenetworks:overworld_prediction", candidates: ["hostilenetworks:overworld_prediction"], amount: 1 }],
        outputs: [{ itemId: "minecraft:redstone", amount: 16 }],
        source: "runtime:RecipeManager",
      },
      {
        recipeId: "hostilenetworks:loot_fabricator/string",
        process: "hostilenetworks:loot_fabricator",
        inputs: [{ itemId: "hostilenetworks:overworld_prediction", candidates: ["hostilenetworks:overworld_prediction"], amount: 1 }],
        outputs: [{ itemId: "minecraft:string", amount: 8 }],
        source: "runtime:RecipeManager",
      },
      {
        recipeId: "chisel_chipped_integration:convert/iron_metal_to_ingot",
        process: "minecraft:crafting_shapeless",
        inputs: [{ itemId: "chisel_chipped_integration:metal_iron_bolted", candidates: ["chisel_chipped_integration:metal_iron_bolted"], amount: 1 }],
        outputs: [{ itemId: "minecraft:iron_ingot", amount: 1 }],
        source: "runtime:RecipeManager",
      },
      {
        recipeId: "chipped:iron_ingot_from_deco",
        process: "minecraft:crafting_shapeless",
        inputs: [{ itemId: "chipped:iron_deco_block", candidates: ["chipped:iron_deco_block"], amount: 1 }],
        outputs: [{ itemId: "minecraft:iron_ingot", amount: 9 }],
        source: "runtime:RecipeManager",
      },
      {
        recipeId: "rechiseled:iron_ingot_from_deco",
        process: "minecraft:crafting_shapeless",
        inputs: [{ itemId: "rechiseled:iron_tiles", candidates: ["rechiseled:iron_tiles"], amount: 1 }],
        outputs: [{ itemId: "minecraft:iron_ingot", amount: 9 }],
        source: "runtime:RecipeManager",
      },
      {
        recipeId: "minecraft:iron_block_to_ingots",
        process: "minecraft:crafting_shapeless",
        inputs: [{ itemId: "minecraft:iron_block", candidates: ["minecraft:iron_block"], amount: 1 }],
        outputs: [{ itemId: "minecraft:iron_ingot", amount: 9 }],
        source: "runtime:RecipeManager",
      },
      // Multi-step modded iron chain
      {
        recipeId: "mekanism:processing/iron/ingot/from_dust_smelting",
        process: "minecraft:smelting",
        inputs: [{ itemId: "mekanism:dust_iron", candidates: ["mekanism:dust_iron"], amount: 1 }],
        outputs: [{ itemId: "minecraft:iron_ingot", amount: 1 }],
        source: "runtime:RecipeManager",
      },
      {
        recipeId: "mekanism:processing/iron/dust/from_dirty_dust",
        process: "mekanism:enriching",
        inputs: [{ itemId: "mekanism:dirty_dust_iron", candidates: ["mekanism:dirty_dust_iron"], amount: 1 }],
        outputs: [{ itemId: "mekanism:dust_iron", amount: 1 }],
        source: "runtime:RecipeManager",
      },
      {
        recipeId: "mekanism:processing/iron/dirty_dust/from_raw",
        process: "mekanism:crushing",
        inputs: [{ itemId: "minecraft:raw_iron", candidates: ["minecraft:raw_iron"], amount: 1 }],
        outputs: [{ itemId: "mekanism:dirty_dust_iron", amount: 1 }],
        source: "runtime:RecipeManager",
      },
      ...atmRecipes,
      {
        recipeId: "minecraft:stick",
        process: "minecraft:crafting_shaped",
        inputs: [{ itemId: "minecraft:oak_planks", candidates: ["minecraft:oak_planks"], amount: 2 }],
        outputs: [{ itemId: "minecraft:stick", amount: 4 }],
        source: "runtime:RecipeManager",
      },
    ];

    const dispenserBom = calculateBom({
      targetItemId: "minecraft:dispenser",
      quantity: 2,
      recipes: fullAtmRecipes,
      inventory: [],
    });
    assert.deepEqual(
      dispenserBom.steps.map((s) => s.recipeId),
      ["minecraft:dispenser", "minecraft:bow", "minecraft:stick", "minecraft:oak_planks"]
    );
    const dispMats = new Map(dispenserBom.materials.map((m) => [m.itemKey, m.grossRequired]));
    assert.equal(dispMats.get("minecraft:cobblestone"), 14);
    assert.equal(dispMats.get("minecraft:redstone"), 2);
    assert.equal(dispMats.get("minecraft:string"), 6);
    assert.equal(dispMats.get("minecraft:oak_log"), 1);
    for (const key of dispMats.keys()) {
      assert.equal(
        /excessive_utilities|hemp_fiber|chisel_chipped_integration|hostilenetworks|redstone_ore|miner_foliot/.test(key),
        false,
        `Unexpected detour material in dispenser BOM: ${key}`
      );
    }

    // Hopper(8) with warehouse/player inventory deduction
    const hopperBom = calculateBom({
      targetItemId: "minecraft:hopper",
      quantity: 8,
      recipes: fullAtmRecipes,
      inventory: [
        { itemId: "minecraft:iron_ingot", count: 5 },
        { itemId: "minecraft:chest", count: 2 },
      ],
    });
    assert.deepEqual(
      hopperBom.steps.map((s) => s.recipeId),
      [
        "minecraft:hopper",
        "minecraft:iron_ingot_from_smelting_raw_iron",
        "minecraft:chest",
        "minecraft:oak_planks",
      ]
    );
    const hopMats = new Map(hopperBom.materials.map((m) => [m.itemKey, m]));
    assert.equal(hopMats.get("minecraft:raw_iron")?.netDeficit, 35);
    assert.equal(hopMats.get("minecraft:oak_log")?.netDeficit, 12);
    for (const key of hopMats.keys()) {
      assert.equal(
        /metal_iron_bolted|chisel|chipped|rechiseled|excessive_utilities|hostilenetworks|miner_foliot|mekanism/.test(key),
        false,
        `Unexpected detour material in hopper BOM: ${key}`
      );
    }

    // analyze_gaps parity (even with existing furnace patterns & reviewRoutes=true)
    const gapPlan = analyzePatternGaps({
      networkId: "ae2:minecraft:overworld:4133,94,56",
      networkKind: "ae2",
      targetItemId: "minecraft:hopper",
      quantity: 4,
      recipes: fullAtmRecipes,
      existingPatterns: [],
      duplicatePatterns: [],
      networkInventory: [],
      reviewRoutes: true,
      extractUnresolved: () => [],
    });
    const baseMatKeys = gapPlan.baseMaterials.map((m) => m.itemKey);
    assert.equal(baseMatKeys.includes("minecraft:raw_iron"), true);
    assert.equal(baseMatKeys.includes("minecraft:oak_log"), true);
    assert.equal(baseMatKeys.some((k) => /metal_iron_bolted|chisel|chipped|rechiseled|mekanism/.test(k)), false);
    const ironChoice = gapPlan.routeChoices?.find((c) => c.itemKey === "minecraft:iron_ingot");
    assert.equal(ironChoice?.recommendedRecipeId, "minecraft:iron_ingot_from_smelting_raw_iron");
    assert.equal(ironChoice?.options[0]?.recipeId, "minecraft:iron_ingot_from_smelting_raw_iron");

    // Stock-aware unpacking: sufficient excessive_utilities:compressed_cobblestone or redstone_block unpacks cleanly;
    // partial stock falls back to raw_material without cycles.
    const sufficientUnpack = calculateBom({
      targetItemId: "minecraft:dispenser",
      quantity: 2,
      recipes: fullAtmRecipes,
      inventory: [
        { itemId: "excessive_utilities:compressed_cobblestone", count: 2 },
        { itemId: "minecraft:redstone_block", count: 1 },
      ],
    });
    assert.deepEqual(sufficientUnpack.pendingConfirmation, []);
    assert.equal(sufficientUnpack.steps.some((s) => s.recipeId === "excessive_utilities:cobblestone_from_compressed"), true);
    assert.equal(sufficientUnpack.steps.some((s) => s.recipeId === "minecraft:redstone"), true);

    const partialUnpack = calculateBom({
      targetItemId: "minecraft:dispenser",
      quantity: 2,
      recipes: fullAtmRecipes,
      inventory: [{ itemId: "excessive_utilities:compressed_cobblestone", count: 1 }],
    });
    assert.deepEqual(partialUnpack.pendingConfirmation, []);
    assert.equal(partialUnpack.steps.some((s) => s.recipeId === "excessive_utilities:cobblestone_from_compressed"), false);
    assert.equal(partialUnpack.materials.some((m) => m.reason === "cycle_external"), false);

    // Explicit preferredRecipes overrides every guard/tier including decorative/IE/hostilenetworks
    const forced = calculateBom({
      targetItemId: "minecraft:dispenser",
      quantity: 1,
      recipes: fullAtmRecipes,
      inventory: [],
      preferredRecipes: {
        "minecraft:string": "immersiveengineering:crafting/string",
        "minecraft:redstone": "hostilenetworks:loot_fabricator/redstone",
      },
    });
    assert.equal(forced.materials.some((m) => m.itemKey === "immersiveengineering:hemp_fiber"), true);
    assert.equal(forced.materials.some((m) => m.itemKey === "hostilenetworks:overworld_prediction"), true);
    assert.equal(forced.recipeSelections.find((s) => s.itemKey === "minecraft:string")?.usedPreferred, true);
    assert.equal(forced.recipeSelections.find((s) => s.itemKey === "minecraft:redstone")?.usedPreferred, true);
  });

  it("AdvisorService BFS over AimMcpDataSource does not chase hemp_fiber, compressed_cobblestone, chisel bricks, or hostilenetworks predictions", async () => {
    const recipeTables: Record<string, string[]> = {
      "minecraft:dispenser": [
        "minecraft:dispenser  -> 1x minecraft:dispenser  <- 7x minecraft:cobblestone + 1x minecraft:bow + 1x minecraft:redstone",
      ],
      "minecraft:cobblestone": [
        "excessive_utilities:cobblestone_from_compressed  -> 9x minecraft:cobblestone  <- 1x excessive_utilities:compressed_cobblestone",
      ],
      "minecraft:bow": [
        "minecraft:bow  -> 1x minecraft:bow  <- 3x minecraft:stick + 3x minecraft:string",
      ],
      "minecraft:string": [
        "immersiveengineering:crafting/string  -> 1x minecraft:string  <- 3x immersiveengineering:hemp_fiber",
        "hostilenetworks:loot_fabricator/string  -> 8x minecraft:string  <- 1x hostilenetworks:overworld_prediction",
      ],
      "minecraft:redstone": [
        "chisel_chipped_integration:convert/redstone_gem_to_dust  -> 9x minecraft:redstone  <- 1x chisel_chipped_integration:gem_redstone_arrayed_bricks",
        "hostilenetworks:loot_fabricator/redstone  -> 16x minecraft:redstone  <- 1x hostilenetworks:overworld_prediction",
        "minecraft:redstone  -> 9x minecraft:redstone  <- 1x minecraft:redstone_block",
      ],
    };

    const queriedItems: string[] = [];
    const source = new AimMcpDataSource({
      bridgeMode: "bridge",
      url: "http://127.0.0.1:38122/mcp",
      token: "tok",
      instancePath: "C:\\nonexistent-lym-4-bfs",
      fetchFn: makeStubBridgeFetch({
        onRecipe: (args) => {
          const item = String(args.item ?? "");
          queriedItems.push(item);
          const lines = recipeTables[item] ?? [];
          return [
            `item: ${item}`,
            `== produced by (${lines.length}) ==`,
            ...(lines.length > 0 ? lines.map((l) => `  ${l}`) : ["  (none)"]),
          ].join("\n");
        },
      }),
    });
    const service = new AdvisorService(source);
    const res = await service.bomCalculate({
      targetItemId: "minecraft:dispenser",
      quantity: 2,
      useVisibleInventory: false,
    });

    assert.deepEqual(res.data.bom.steps.map((s) => s.recipeId), ["minecraft:dispenser", "minecraft:bow"]);
    for (const forbidden of [
      "immersiveengineering:hemp_fiber",
      "excessive_utilities:compressed_cobblestone",
      "chisel_chipped_integration:gem_redstone_arrayed_bricks",
      "hostilenetworks:overworld_prediction",
    ]) {
      assert.equal(queriedItems.includes(forbidden), false, `BFS should not query ${forbidden}`);
    }
  });

  it("AdvisorService.bomCalculate over AimMcpDataSource prioritizes Tier 0-1 BFS inputs (>25 recipes) and honors explicit preferredRecipes", async () => {
    // Generate >25 decoy detour recipes/ingredients that would exhaust the 25-item BFS budget if enqueued first.
    const decoyMinerLines = Array.from({ length: 30 }, (_, idx) => {
      const dummyId = `occultism:dummy_reagent_${idx}`;
      return `occultism:miner/reagent_${idx}  -> 1x minecraft:iron_ingot  <- 1x ${dummyId}`;
    });

    const recipeTables: Record<string, string[]> = {
      "minecraft:hopper": [
        "occultism:miner/ores/iron_hopper_detour  -> 1x minecraft:hopper  <- 1x occultism:miner_foliot_unspecialized + 1x occultism:decoy_core",
        "minecraft:hopper  -> 1x minecraft:hopper  <- 5x minecraft:iron_ingot + 1x minecraft:chest",
      ],
      "minecraft:iron_ingot": [
        "exdeorum:iron_ingot_from_compressed  -> 9x minecraft:iron_ingot  <- 1x exdeorum:compressed_iron_block",
        "minecraft:iron_ingot_from_smelting_deepslate_iron_ore  -> 1x minecraft:iron_ingot  <- 1x minecraft:deepslate_iron_ore",
        ...decoyMinerLines,
        "minecraft:iron_ingot_from_smelting_raw_iron  -> 1x minecraft:iron_ingot  <- 1x minecraft:raw_iron",
      ],
      "minecraft:chest": [
        "minecraft:chest  -> 1x minecraft:chest  <- 8x minecraft:oak_planks",
      ],
      "minecraft:oak_planks": [
        "exdeorum:planks_from_compressed  -> 9x minecraft:oak_planks  <- 1x exdeorum:compressed_planks",
        "minecraft:oak_planks  -> 4x minecraft:oak_planks  <- 1x minecraft:oak_log",
      ],
      "minecraft:deepslate_iron_ore": [
        "occultism:miner/ores/deepslate_iron_ore  -> 1x minecraft:deepslate_iron_ore  <- 1x occultism:miner_foliot_unspecialized",
      ],
      "minecraft:dispenser": [
        "minecraft:dispenser  -> 1x minecraft:dispenser  <- 7x minecraft:cobblestone + 1x minecraft:bow + 1x minecraft:redstone",
      ],
      "minecraft:cobblestone": [
        "exdeorum:cobblestone_from_compressed  -> 9x minecraft:cobblestone  <- 1x exdeorum:compressed_cobblestone",
        ...decoyMinerLines.map((_, idx) => `exdeorum:sieve/cobble_${idx}  -> 1x minecraft:cobblestone  <- 1x exdeorum:sieve_mesh_${idx}`),
      ],
      "minecraft:bow": [
        "minecraft:bow  -> 1x minecraft:bow  <- 3x minecraft:stick + 3x minecraft:string",
      ],
      "minecraft:redstone": [
        "minecraft:redstone_from_smelting_deepslate_redstone_ore  -> 1x minecraft:redstone  <- 1x minecraft:deepslate_redstone_ore",
        "occultism:miner/redstone  -> 1x minecraft:redstone  <- 1x occultism:miner_foliot_unspecialized",
      ],
      "minecraft:deepslate_redstone_ore": [
        "occultism:miner/ores/deepslate_redstone_ore  -> 1x minecraft:deepslate_redstone_ore  <- 1x occultism:miner_foliot_unspecialized",
      ],
    };

    const queriedItems: string[] = [];
    const source = new AimMcpDataSource({
      bridgeMode: "bridge",
      url: "http://127.0.0.1:38122/mcp",
      token: "tok",
      instancePath: "C:\\nonexistent-v04-38",
      fetchFn: makeStubBridgeFetch({
        onRecipe: (args) => {
          const item = String(args.item ?? "");
          queriedItems.push(item);
          const lines = recipeTables[item] ?? [];
          return [
            `item: ${item}`,
            `== produced by (${lines.length}) ==`,
            ...(lines.length > 0 ? lines.map((l) => `  ${l}`) : ["  (none)"]),
          ].join("\n");
        },
      }),
    });
    const service = new AdvisorService(source);

    const hopperRes = await service.bomCalculate({
      targetItemId: "minecraft:hopper",
      quantity: 8,
      useVisibleInventory: false,
    });
    const hopperSteps = hopperRes.data.bom.steps.map((s) => s.recipeId);
    assert.equal(hopperSteps.includes("minecraft:hopper"), true);
    assert.equal(hopperSteps.includes("minecraft:chest"), true);
    assert.equal(hopperSteps.includes("minecraft:oak_planks"), true);
    assert.equal(hopperSteps.includes("minecraft:iron_ingot_from_smelting_raw_iron"), true);
    assert.equal(queriedItems.some((q) => q.startsWith("occultism:dummy_reagent_")), false);
    assert.equal(hopperRes.data.bom.materials.some((m) => m.itemKey.includes("miner_foliot")), false);

    const dispenserRes = await service.bomCalculate({
      targetItemId: "minecraft:dispenser",
      quantity: 2,
      useVisibleInventory: false,
    });
    assert.deepEqual(
      dispenserRes.data.bom.steps.map((s) => s.recipeId),
      ["minecraft:dispenser", "minecraft:bow"]
    );
    assert.equal(
      dispenserRes.data.bom.materials.some((m) => m.itemKey === "exdeorum:compressed_cobblestone"),
      false
    );

    // Explicit preferredRecipes still wins even when choosing a Tier 3/4 route (fresh source so cache does not short-circuit BFS).
    const explicitSource = new AimMcpDataSource({
      bridgeMode: "bridge",
      url: "http://127.0.0.1:38122/mcp",
      token: "tok",
      instancePath: "C:\\nonexistent-v04-38-explicit",
      fetchFn: makeStubBridgeFetch({
        onRecipe: (args) => {
          const item = String(args.item ?? "");
          const lines = recipeTables[item] ?? [];
          return [
            `item: ${item}`,
            `== produced by (${lines.length}) ==`,
            ...(lines.length > 0 ? lines.map((l) => `  ${l}`) : ["  (none)"]),
          ].join("\n");
        },
      }),
    });
    const explicitService = new AdvisorService(explicitSource);
    const explicitRes = await explicitService.bomCalculate({
      targetItemId: "minecraft:iron_ingot",
      quantity: 4,
      useVisibleInventory: false,
      preferredRecipes: {
        "minecraft:iron_ingot": "minecraft:iron_ingot_from_smelting_deepslate_iron_ore",
        "minecraft:deepslate_iron_ore": "occultism:miner/ores/deepslate_iron_ore",
      },
    });
    assert.deepEqual(
      explicitRes.data.bom.steps.map((s) => s.recipeId),
      ["minecraft:iron_ingot_from_smelting_deepslate_iron_ore", "occultism:miner/ores/deepslate_iron_ore"]
    );
    const ingotSel = explicitRes.data.bom.recipeSelections.find((s) => s.itemKey === "minecraft:iron_ingot");
    assert.equal(ingotSel?.usedPreferred, true);
  });
});

describe("#39 Hopper single deduplicated view & Lever powered state", () => {
  it("MockDataSource world_inspect_block on lever (107, 64, -18) returns kind=lever, powered=true, facing=north, attachFace=wall", async () => {
    const mock = new MockDataSource("default");
    const service = new AdvisorService(mock);

    const res = await service.worldInspectBlock({ x: 107, y: 64, z: -18 });
    assert.equal(res.data.blockId, "minecraft:lever");
    assert.equal(res.data.machine?.kind, "lever");
    assert.equal(res.data.machine?.powered, true);
    assert.equal(res.data.machine?.facing, "north");
    assert.equal(res.data.machine?.attachFace, "wall");
  });

  it("AimMcpDataSource parses mc_inspect_block JSON for lever (powered true/false) and single deduplicated hopper view", async () => {
    let leverPowered = false;
    const source = new AimMcpDataSource({
      bridgeMode: "bridge",
      url: "http://127.0.0.1:38122/mcp",
      token: "tok",
      instancePath: "C:\\nonexistent-v04-39",
      fetchFn: makeStubBridgeFetch({
        onInspectBlock: (args) => {
          if (args.x === 4137 && args.y === 94 && args.z === 43) {
            return {
              targetSource: "coordinates",
              targetFound: true,
              reason: null,
              message: null,
              dimension: "minecraft:overworld",
              position: { x: 4137, y: 94, z: 43 },
              face: null,
              sameDimension: true,
              distance: 2.0,
              loaded: true,
              blockId: "minecraft:hopper",
              blockName: "Hopper",
              hasBlockEntity: true,
              resampled: false,
              skipped: false,
              capabilities: ["items"],
              itemViews: [
                {
                  source: "item_handler",
                  relation: "primary",
                  sides: ["unsided", "up", "down", "north", "south", "east", "west"],
                  totalSlots: 5,
                  occupiedSlots: 1,
                  items: [{ itemId: "minecraft:iron_ingot", count: 8 }],
                  slots: [{ slot: 0, itemId: "minecraft:iron_ingot", count: 8 }],
                },
              ],
              fluidViews: [],
              energyViews: [],
              machine: {
                kind: "hopper",
                facing: "down",
                enabled: true,
                redstoneLocked: false,
                transferCooldown: 0,
              },
              warnings: [],
            };
          }
          return {
            targetSource: "coordinates",
            targetFound: true,
            reason: null,
            message: null,
            dimension: "minecraft:overworld",
            position: { x: 107, y: 64, z: -18 },
            face: null,
            sameDimension: true,
            distance: 3.1,
            loaded: true,
            blockId: "minecraft:lever",
            blockName: "Lever",
            hasBlockEntity: false,
            resampled: false,
            skipped: false,
            capabilities: [],
            itemViews: [],
            fluidViews: [],
            energyViews: [],
            machine: {
              kind: "lever",
              facing: "north",
              powered: leverPowered,
              attachFace: "wall",
            },
          };
        },
      }),
    });

    const leverOff = await source.inspectBlock({ x: 107, y: 64, z: -18 });
    assert.equal(leverOff.data.machine?.kind, "lever");
    assert.equal(leverOff.data.machine?.powered, false);
    assert.equal(leverOff.data.machine?.attachFace, "wall");

    leverPowered = true;
    const leverOn = await source.inspectBlock({ x: 107, y: 64, z: -18 });
    assert.equal(leverOn.data.machine?.powered, true);

    const hopper = await source.inspectBlock({ x: 4137, y: 94, z: 43 });
    assert.equal(hopper.data.machine?.kind, "hopper");
    assert.equal(hopper.data.itemViews.length, 1);
    assert.equal(hopper.data.itemViews[0]?.sides.length, 7);
    assert.equal(hopper.data.warnings?.length ?? 0, 0);

    const inspectorSrc = readRepoText(
      "bridge-mod/src/main/java/dev/mineagent/bridge/BlockInspector.java"
    );
    assert.match(inspectorSrc, /VanillaHopperItemHandler\.class/);
    assert.match(inspectorSrc, /instanceof LeverBlock/);
    assert.match(inspectorSrc, /LeverBlock\.POWERED/);
  });
});

describe("#40 quest_plan_path resolved titles & Java long ID preservation", () => {
  it("resolves Welcome node 5327101054562844445 and preserves exact 64-bit Java long IDs without (untitled)", async () => {
    const instanceDir = createTempDir("mineagent-v04-40-");
    const source = new AimMcpDataSource({
      bridgeMode: "bridge",
      url: "http://127.0.0.1:38122/mcp",
      token: "tok",
      instancePath: instanceDir,
      fetchFn: makeStubBridgeFetch({
        onQuests: () =>
          [
            "team: PlayerA#00000000 (00000000-0000-0000-0000-000000000001)",
            "",
            "== &6Getting Started  [id=6557354777333755554]  1/3 completed ==",
            "  [x] &dWelcome  id=5327101054562844445  tasks=1",
            "  [ ] Craft a Sieve  id=-9223372036854775808  tasks=1",
            "  [ ] Automated   Cobble  id=7382910485719283747  tasks=1 (started)",
          ].join("\n"),
      }),
    });
    const service = new AdvisorService(source);

    const plan = await service.questPlanPath({});
    assert.equal(plan.data.totalNodeCount, 3);
    assert.deepEqual(
      plan.data.nodes.map((n) => ({ id: n.id, title: n.title, chapter: n.chapter })),
      [
        { id: "5327101054562844445", title: "Welcome", chapter: "Getting Started" },
        {
          id: "-9223372036854775808",
          title: "Craft a Sieve",
          chapter: "Getting Started",
        },
        {
          id: "7382910485719283747",
          title: "Automated   Cobble",
          chapter: "Getting Started",
        },
      ]
    );
    assert.equal(plan.data.nodes.some((n) => n.title === "(untitled)"), false);

    const questApiSrc = readRepoText(
      "bridge-mod/src/main/java/dev/mineagent/bridge/quests/QuestApiImpl.java"
    );
    assert.match(questApiSrc, /loadLocaleInto\(langDir,\s*"en_us",\s*out\)/);
    assert.match(questApiSrc, /Path splitDir = langDir\.resolve\(locale\)/);
    assert.match(questApiSrc, /quest\.getTasks\(\)/);
    assert.match(questApiSrc, /object\.getTitle\(\)/);
    assert.equal(questApiSrc.includes("getAltTitle"), false);
  });
});

describe("#41 nearby & region scan requestedChunks === loadedChunks + unloadedChunks", () => {
  it("sums multi-batch mc_scan_nearby and mc_scan_region coverage without double-counting deferred chunks", async () => {
    const workspaceDir = createTempDir("mineagent-v04-41-");
    const mkCov = (requestedChunks: number, loadedChunks: number) => ({
      requestedChunks,
      loadedChunks,
      unloadedChunks: 0,
      unloadedDirections: [],
      scannedCandidates: requestedChunks * 60,
      skippedCandidates: 0,
      skippedSources: [],
      unverifiedSources: 0,
      ordinaryBlocksNote: "Block entities only.",
      truncated: false,
      completeWithinScope: true,
      samplingWindow: {
        startedAt: "2026-12-25T01:00:00.000Z",
        completedAt: "2026-12-25T01:00:00.050Z",
      },
      stats: { slices: 2, maxSliceMs: 1.0, totalMs: 2.0 },
    });

    const source = new AimMcpDataSource({
      bridgeMode: "bridge",
      url: "http://127.0.0.1:38122/mcp",
      token: "tok",
      instancePath: "C:\\nonexistent-v04-41",
      fetchFn: makeStubBridgeFetch({
        onScanNearby: (args) => {
          if (!args.cursor) {
            return {
              items: [{ itemId: "minecraft:iron_ingot", count: 10 }],
              bounds: {
                dimension: "minecraft:overworld",
                origin: { x: 100, y: 64, z: -18 },
                minX: 84,
                maxX: 116,
                minY: 56,
                maxY: 72,
                minZ: -34,
                maxZ: -2,
              },
              coverage: mkCov(4, 4),
              sources: [
                {
                  sourceId: "chest:minecraft:overworld:100,64,-18",
                  category: "storage",
                  blockId: "minecraft:chest",
                  kind: "chest",
                  positions: [{ x: 100, y: 64, z: -18 }],
                  distance: 1,
                  direction: "north",
                  items: [{ itemId: "minecraft:iron_ingot", count: 10 }],
                },
              ],
              machineSources: [],
              proxySources: [],
              pagination: { page: 0, pageSize: 256, totalSources: 1, hasMorePages: false },
              scanCursor: "nearby_batch_2",
              hasMoreBatches: true,
              warnings: [],
            };
          }
          return {
            items: [{ itemId: "minecraft:iron_ingot", count: 5 }],
            bounds: {
              dimension: "minecraft:overworld",
              origin: { x: 100, y: 64, z: -18 },
              minX: 84,
              maxX: 116,
              minY: 56,
              maxY: 72,
              minZ: -34,
              maxZ: -2,
            },
            coverage: mkCov(5, 5),
            sources: [
              {
                sourceId: "barrel:minecraft:overworld:105,64,-18",
                category: "storage",
                blockId: "minecraft:barrel",
                kind: "barrel",
                positions: [{ x: 105, y: 64, z: -18 }],
                distance: 5,
                direction: "east",
                items: [{ itemId: "minecraft:iron_ingot", count: 5 }],
              },
            ],
            machineSources: [],
            proxySources: [],
            pagination: { page: 0, pageSize: 256, totalSources: 1, hasMorePages: false },
            scanCursor: null,
            hasMoreBatches: false,
            warnings: [],
          };
        },
        onScanRegion: (args) => {
          if (!args.cursor) {
            return {
              regionsRevision: 1,
              dimension: "minecraft:overworld",
              coverage: mkCov(4, 4),
              devices: [
                {
                  sourceId: "chest:minecraft:overworld:100,64,-18",
                  blockId: "minecraft:chest",
                  kind: "chest",
                  category: "storage",
                  positions: [{ x: 100, y: 64, z: -18 }],
                  regionIds: ["base-1f"],
                  distance: 1,
                  direction: "north",
                  capabilities: ["items"],
                },
              ],
              sources: [],
              machineSources: [],
              proxySources: [],
              pagination: { page: 0, pageSize: 256, totalDevices: 1, totalSources: 0, hasMorePages: false },
              scanCursor: "region_batch_2",
              hasMoreBatches: true,
              warnings: [],
            };
          }
          return {
            regionsRevision: 1,
            dimension: "minecraft:overworld",
            coverage: mkCov(5, 5),
            devices: [
              {
                sourceId: "barrel:minecraft:overworld:105,64,-18",
                blockId: "minecraft:barrel",
                kind: "barrel",
                category: "storage",
                positions: [{ x: 105, y: 64, z: -18 }],
                regionIds: ["base-1f"],
                distance: 5,
                direction: "east",
                capabilities: ["items"],
              },
            ],
            sources: [],
            machineSources: [],
            proxySources: [],
            pagination: { page: 0, pageSize: 256, totalDevices: 1, totalSources: 0, hasMorePages: false },
            scanCursor: null,
            hasMoreBatches: false,
            warnings: [],
          };
        },
      }),
    });
    const service = new AdvisorService(source, undefined, { workspaceDir });

    const nearby = await service.storageGetInventory({ scope: "nearby" });
    assert.equal(nearby.data.nearby?.coverage.requestedChunks, 9);
    assert.equal(nearby.data.nearby?.coverage.loadedChunks, 9);
    assert.equal(nearby.data.nearby?.coverage.unloadedChunks, 0);
    assert.equal(nearby.data.nearby?.coverage.completeWithinScope, true);
    assert.equal(
      nearby.data.nearby?.coverage.requestedChunks,
      (nearby.data.nearby?.coverage.loadedChunks ?? 0) + (nearby.data.nearby?.coverage.unloadedChunks ?? 0)
    );

    await service.regionEdit({
      expectedRevision: 0,
      target: "region",
      action: "create",
      id: "base-1f",
      name: "Base 1F",
      type: "storage",
      dimension: "minecraft:overworld",
      shape: "cuboid",
      cornerA: { x: 96, y: 56, z: -24 },
      cornerB: { x: 112, y: 65, z: -8 },
    });

    const region = await service.regionInspect({ regionIds: ["base-1f"] });
    assert.equal(region.data.coverage.requestedChunks, 9);
    assert.equal(region.data.coverage.loadedChunks, 9);
    assert.equal(region.data.coverage.unloadedChunks, 0);
    assert.equal(region.data.coverage.completeWithinScope, true);
    assert.equal(region.data.devices.length, 2);

    const nearbyScannerSrc = readRepoText(
      "bridge-mod/src/main/java/dev/mineagent/bridge/NearbyScanner.java"
    );
    const regionScannerSrc = readRepoText(
      "bridge-mod/src/main/java/dev/mineagent/bridge/RegionScanner.java"
    );
    assert.match(nearbyScannerSrc, /d\.requestedChunks\s*=\s*idx;/);
    assert.match(regionScannerSrc, /d\.requestedChunks\s*=\s*idx;/);
  });
});

describe("#42 Placed sophisticatedbackpacks:gold_backpack storage classification & BOM deduction", () => {
  it("MockDataSource(includePlacedBackpack=true) classifies gold_backpack as storage backpack, adds stock, and reduces BOM deficit", async () => {
    const withoutBp = new AdvisorService(new MockDataSource("default", { includePlacedBackpack: false }));
    const withBp = new AdvisorService(new MockDataSource("default", { includePlacedBackpack: true }));

    const invBase = await withoutBp.storageGetInventory({ scope: "nearby", itemId: "minecraft:iron_ingot" });
    const invBp = await withBp.storageGetInventory({ scope: "nearby", itemId: "minecraft:iron_ingot" });

    assert.equal(invBase.data.items[0]?.count, 34);
    assert.equal(invBp.data.items[0]?.count, 46);
    const bpSource = invBp.data.nearby?.sources.find(
      (s) => s.blockId === "sophisticatedbackpacks:gold_backpack"
    );
    assert.ok(bpSource);
    assert.equal(bpSource.kind, "backpack");
    assert.equal(bpSource.category, "storage");
    assert.equal(
      invBp.data.nearby?.machineSources.some((m) => m.blockId === "sophisticatedbackpacks:gold_backpack"),
      false
    );

    const bomBase = await withoutBp.bomCalculate({
      targetItemId: "minecraft:hopper",
      quantity: 10,
      inventoryScope: "nearby",
    });
    const bomBp = await withBp.bomCalculate({
      targetItemId: "minecraft:hopper",
      quantity: 10,
      inventoryScope: "nearby",
    });
    const ingotBase = bomBase.data.bom.materials.find((m) => m.itemKey === "minecraft:iron_ingot");
    const ingotBp = bomBp.data.bom.materials.find((m) => m.itemKey === "minecraft:iron_ingot");
    assert.equal(ingotBase?.fromInventory, 34);
    assert.equal(ingotBase?.netDeficit, 16);
    assert.equal(ingotBp?.fromInventory, 46);
    assert.equal(ingotBp?.netDeficit, 4);
  });

  it("AimMcpDataSource nearby & region scans retain gold_backpack in storage sources and deduct in BOM", async () => {
    const workspaceDir = createTempDir("mineagent-v04-42-");
    const backpackSource = {
      sourceId: "backpack:minecraft:overworld:108,64,-18",
      category: "storage" as const,
      blockId: "sophisticatedbackpacks:gold_backpack",
      blockName: "Gold Backpack",
      kind: "backpack",
      positions: [{ x: 108, y: 64, z: -18 }],
      regionIds: ["base-1f"],
      distance: 4.2,
      direction: "east",
      items: [{ itemId: "minecraft:iron_ingot", count: 12 }],
      totalSlots: 81,
      occupiedSlots: 1,
    };
    const cov = {
      requestedChunks: 4,
      loadedChunks: 4,
      unloadedChunks: 0,
      unloadedDirections: [],
      scannedCandidates: 1,
      skippedCandidates: 0,
      skippedSources: [],
      unverifiedSources: 0,
      ordinaryBlocksNote: "Block entities only.",
      truncated: false,
      completeWithinScope: true,
      samplingWindow: {
        startedAt: "2026-12-25T01:00:00.000Z",
        completedAt: "2026-12-25T01:00:00.050Z",
      },
      stats: { slices: 1, maxSliceMs: 0.5, totalMs: 0.5 },
    };

    const source = new AimMcpDataSource({
      bridgeMode: "bridge",
      url: "http://127.0.0.1:38122/mcp",
      token: "tok",
      instancePath: "C:\\nonexistent-v04-42",
      fetchFn: makeStubBridgeFetch({
        onScanNearby: () => ({
          items: [{ itemId: "minecraft:iron_ingot", count: 12 }],
          bounds: {
            dimension: "minecraft:overworld",
            origin: { x: 100, y: 64, z: -18 },
            minX: 84,
            maxX: 116,
            minY: 56,
            maxY: 72,
            minZ: -34,
            maxZ: -2,
          },
          coverage: cov,
          sources: [backpackSource],
          machineSources: [],
          proxySources: [],
          pagination: { page: 0, pageSize: 256, totalSources: 1, hasMorePages: false },
          scanCursor: null,
          hasMoreBatches: false,
          warnings: [],
        }),
        onScanRegion: () => ({
          regionsRevision: 1,
          dimension: "minecraft:overworld",
          coverage: cov,
          items: [{ itemId: "minecraft:iron_ingot", count: 12 }],
          sources: [backpackSource],
          machineSources: [],
          proxySources: [],
          pagination: { page: 0, pageSize: 256, totalSources: 1, hasMorePages: false },
          scanCursor: null,
          hasMoreBatches: false,
          warnings: [],
        }),
        onRecipe: (args) => {
          if (args.item === "minecraft:hopper") {
            return [
              "item: minecraft:hopper",
              "== produced by (1) ==",
              "  minecraft:hopper  -> 1x minecraft:hopper  <- 5x minecraft:iron_ingot + 1x minecraft:chest",
            ].join("\n");
          }
          return `item: ${String(args.item)}\n== produced by (0) ==\n  (none)`;
        },
      }),
    });
    const service = new AdvisorService(source, undefined, { workspaceDir });

    await service.regionEdit({
      expectedRevision: 0,
      target: "region",
      action: "create",
      id: "base-1f",
      name: "Base 1F",
      type: "storage",
      dimension: "minecraft:overworld",
      shape: "cuboid",
      cornerA: { x: 96, y: 56, z: -24 },
      cornerB: { x: 112, y: 65, z: -8 },
    });

    const nearbyInv = await service.storageGetInventory({ scope: "nearby" });
    assert.equal(nearbyInv.data.items[0]?.count, 12);
    assert.equal(nearbyInv.data.nearby?.sources[0]?.kind, "backpack");

    const bomRes = await service.bomCalculate({
      targetItemId: "minecraft:hopper",
      quantity: 3,
      inventoryScope: "regions",
      regionIds: ["base-1f"],
    });
    const ingot = bomRes.data.bom.materials.find((m) => m.itemKey === "minecraft:iron_ingot");
    assert.equal(ingot?.grossRequired, 15);
    assert.equal(ingot?.fromInventory, 12);
    assert.equal(ingot?.netDeficit, 3);

    const nearbyScannerSrc = readRepoText(
      "bridge-mod/src/main/java/dev/mineagent/bridge/NearbyScanner.java"
    );
    const storageIdx = nearbyScannerSrc.indexOf("STORAGE_CONTAINER_ID_PATTERN.matcher(safeId).find()");
    const fluidEnergyIdx = nearbyScannerSrc.indexOf("if (hasFluid || hasEnergy)");
    assert.ok(storageIdx > 0 && fluidEnergyIdx > storageIdx);
  });
});

describe("#34 Singleplayer two-tier world_run_command", () => {
  it("keeps 13 default tools and rejects world_run_command & run_command when enableCommandTools is false", async () => {
    const mock = new MockDataSource("default");
    const defaultService = new AdvisorService(mock);

    await assert.rejects(
      () => defaultService.worldRunCommand({ command: "/seed" }),
      (err: unknown) => err instanceof AdvisorError && err.code === "CAPABILITY_UNAVAILABLE"
    );

    await withMcpClient(defaultService, {}, async (client) => {
      const { tools } = await client.listTools();
      assert.deepEqual(
        tools.map((t) => t.name),
        [...READ_ONLY_TOOL_NAMES, ...LOCAL_ARCHIVE_TOOL_NAMES]
      );
      assert.equal(tools.length, 15);

      for (const toolName of ["world_run_command", "run_command"]) {
        const res = await client.callTool({ name: toolName, arguments: { command: "/seed" } });
        assert.equal(isToolError(res), true);
        assert.equal((parseToolJson(res).error as { code?: string })?.code, "CAPABILITY_UNAVAILABLE");
      }
    });
  });

  it("blocks open-to-LAN / non-singleplayer worlds immediately before token minting for Tier 1 and Tier 2", async () => {
    const lanMock = new MockDataSource("lan-open");
    const lanService = new AdvisorService(lanMock, undefined, { enableCommandTools: true });

    for (const cmd of ["/seed", "/reload", "/give @p minecraft:iron_ingot 4", "/setblock 0 64 0 minecraft:stone"]) {
      await assert.rejects(
        () => lanService.worldRunCommand({ command: cmd }),
        (err: unknown) => err instanceof AdvisorError && err.code === "NOT_SINGLEPLAYER"
      );
    }

    // Also test flipping openToLan mid-session on live AimMcpDataSource
    let openToLan = false;
    let commandCalls = 0;
    const bridgeSource = new AimMcpDataSource({
      bridgeMode: "bridge",
      url: "http://127.0.0.1:38122/mcp",
      token: "tok",
      instancePath: "C:\\nonexistent-v04-34-lan",
      fetchFn: makeStubBridgeFetch({
        openToLan: () => openToLan,
        onRunCommand: () => {
          commandCalls += 1;
          return { payload: {} };
        },
      }),
    });
    const bridgeService = new AdvisorService(bridgeSource, undefined, { enableCommandTools: true });
    openToLan = true;
    await assert.rejects(
      () => bridgeService.worldRunCommand({ command: "/give @p minecraft:stone 1" }),
      (err: unknown) => err instanceof AdvisorError && err.code === "NOT_SINGLEPLAYER"
    );
    assert.equal(commandCalls, 0);
  });

  it("unconditionally rejects blocklisted commands, wrapper bypasses, and injection syntax even with confirmed=true", async () => {
    const mock = new MockDataSource("default");
    const service = new AdvisorService(mock, undefined, { enableCommandTools: true });

    const blockedCommands = [
      "/publish",
      "/publish 25565",
      "/stop",
      "/op PlayerA",
      "//publish",
      "/ publish",
      "/execute as @a run publish",
      "/execute as @a at @s run minecraft:stop",
      "/seed; publish",
      "/seed\npublish",
    ];

    for (const cmd of blockedCommands) {
      await assert.rejects(
        () => service.worldRunCommand({ command: cmd }),
        (err: unknown) => err instanceof AdvisorError && err.code === "INVALID_ARGUMENT",
        `Expected INVALID_ARGUMENT for unconfirmed blocked command: ${cmd}`
      );
      await assert.rejects(
        () =>
          service.worldRunCommand({
            command: cmd,
            confirmed: true,
            confirmationToken: "cmdconf_fake",
          }),
        (err: unknown) => err instanceof AdvisorError && err.code === "INVALID_ARGUMENT",
        `Expected INVALID_ARGUMENT for confirmed=true blocked command: ${cmd}`
      );
    }
  });

  it("executes Tier 1 safe_whitelist commands immediately and supports async /reload dataRevision advance", async () => {
    const mock = new MockDataSource("default");
    const mockService = new AdvisorService(mock, undefined, { enableCommandTools: true });
    const revBefore = mock.getCurrentDataRevision();

    for (const cmd of [
      "/seed",
      "/list",
      "/time query daytime",
      "/gamerule keepInventory",
      "/difficulty",
      "/locate structure minecraft:village",
      "/neoforge tps",
    ]) {
      const res = await mockService.worldRunCommand({ command: cmd });
      assert.equal(res.data.executed, true);
      assert.equal(res.data.requiresConfirmation, false);
      assert.equal(res.data.tier, "safe_whitelist");
    }

    const reloadRes = await mockService.worldRunCommand({ command: "/reload" });
    assert.equal(reloadRes.data.executed, true);
    assert.equal(reloadRes.data.tier, "safe_whitelist");
    assert.equal(reloadRes.dataRevision, revBefore + 1);
    assert.equal(reloadRes.data.dataRevisionAfter, revBefore + 1);

    // Async /reload over AimMcpDataSource: mc_run_command returns dataRevisionAfter=1 while
    // post-execution getLiveContext observes OnDatapackSyncEvent advancing dataRevision to 2.
    let currentRev = 1;
    const bridgeSource = new AimMcpDataSource({
      bridgeMode: "bridge",
      url: "http://127.0.0.1:38122/mcp",
      token: "tok",
      instancePath: "C:\\nonexistent-v04-34-reload",
      fetchFn: makeStubBridgeFetch({
        dataRevision: () => currentRev,
        onRunCommand: (args) => {
          const revWhenCommandRan = currentRev;
          currentRev += 1; // Simulate OnDatapackSyncEvent firing on subsequent server tick
          return {
            payload: {
              executed: true,
              requiresConfirmation: false,
              tier: "safe_whitelist",
              normalizedCommand: String(args.command),
              rootCommand: "reload",
              success: true,
              returnValue: 1,
              output: ["Reloading!"],
              dataRevisionAfter: revWhenCommandRan,
              message: "Executed /reload.",
            },
          };
        },
      }),
    });
    const bridgeService = new AdvisorService(bridgeSource, undefined, { enableCommandTools: true });
    const asyncReload = await bridgeService.worldRunCommand({ command: "/reload" });
    assert.equal(asyncReload.data.executed, true);
    assert.equal(asyncReload.dataRevision, 2);
  });

  it("enforces two-step confirmationToken lifecycle for Tier 2 commands and rejects reuse, mismatch, fabricated tokens, and session switch", async () => {
    const baseMock = new MockDataSource("default");
    const runCommandCalls: string[] = [];
    const spySource: GameDataSource = {
      kind: baseMock.kind,
      getProfile: (sessionId) => baseMock.getProfile(sessionId),
      getPlayerContext: (sessionId) => baseMock.getPlayerContext(sessionId),
      queryRecipes: (input) => baseMock.queryRecipes(input),
      getInventory: (scope, sessionId, options) => baseMock.getInventory(scope, sessionId, options),
      getQuestProgress: (sessionId) => baseMock.getQuestProgress(sessionId),
      async runCommand(input) {
        runCommandCalls.push(input.command);
        return baseMock.runCommand(input);
      },
    };
    const service = new AdvisorService(spySource, undefined, { enableCommandTools: true });

    // Tier 2 without confirmation never calls upstream runCommand
    for (const cmd of [
      "/give @p minecraft:iron_ingot 4",
      "/setblock 10 64 10 minecraft:stone",
      "/gamerule keepInventory true",
      "/difficulty hard",
      "/time set day",
    ]) {
      const pending = await service.worldRunCommand({ command: cmd });
      assert.equal(pending.data.executed, false);
      assert.equal(pending.data.requiresConfirmation, true);
      assert.equal(pending.data.tier, "confirmation_required");
      assert.ok(pending.data.confirmationToken?.startsWith("cmdconf_"));
    }
    assert.equal(runCommandCalls.length, 0);

    // Full execute-once + reject reuse + reject mismatch + reject invalid/blank/fabricated tokens
    const givePending = await service.worldRunCommand({ command: "/give @p minecraft:iron_ingot 4" });
    const giveToken = givePending.data.confirmationToken!;

    // Mismatched command with valid token -> INVALID_ARGUMENT, token remains unconsumed or command does not execute
    await assert.rejects(
      () =>
        service.worldRunCommand({
          command: "/give @p minecraft:diamond 64",
          confirmed: true,
          confirmationToken: giveToken,
        }),
      (err: unknown) => err instanceof AdvisorError && err.code === "INVALID_ARGUMENT"
    );
    assert.equal(runCommandCalls.length, 0);

    // Missing or blank confirmation fields -> INVALID_ARGUMENT
    for (const badConfirm of [
      { command: "/give @p minecraft:iron_ingot 4", confirmed: true },
      { command: "/give @p minecraft:iron_ingot 4", confirmed: true, confirmationToken: "   " },
      { command: "/give @p minecraft:iron_ingot 4", confirmed: false, confirmationToken: giveToken },
    ]) {
      await assert.rejects(
        () => service.worldRunCommand(badConfirm),
        (err: unknown) => err instanceof AdvisorError && err.code === "INVALID_ARGUMENT"
      );
    }

    // Fabricated token -> CONFLICT
    await assert.rejects(
      () =>
        service.worldRunCommand({
          command: "/give @p minecraft:iron_ingot 4",
          confirmed: true,
          confirmationToken: "cmdconf_does-not-exist",
        }),
      (err: unknown) => err instanceof AdvisorError && err.code === "CONFLICT"
    );

    // Valid confirmation executes exactly once
    const executed = await service.worldRunCommand({
      command: "/give @p minecraft:iron_ingot 4",
      confirmed: true,
      confirmationToken: giveToken,
    });
    assert.equal(executed.data.executed, true);
    assert.equal(executed.data.requiresConfirmation, false);
    assert.equal(executed.data.tier, "confirmation_required");
    assert.deepEqual(runCommandCalls, ["give @p minecraft:iron_ingot 4"]);

    // Token reuse fails with CONFLICT and does not re-execute
    await assert.rejects(
      () =>
        service.worldRunCommand({
          command: "/give @p minecraft:iron_ingot 4",
          confirmed: true,
          confirmationToken: giveToken,
        }),
      (err: unknown) => err instanceof AdvisorError && err.code === "CONFLICT"
    );
    assert.equal(runCommandCalls.length, 1);

    // Session/world switch invalidates pending confirmationToken -> SESSION_EXPIRED
    const setblockPending = await service.worldRunCommand({
      command: "/setblock 10 64 10 minecraft:stone",
    });
    baseMock.restartWorld();
    await assert.rejects(
      () =>
        service.worldRunCommand({
          command: "/setblock 10 64 10 minecraft:stone",
          confirmed: true,
          confirmationToken: setblockPending.data.confirmationToken,
        }),
      (err: unknown) => err instanceof AdvisorError && err.code === "SESSION_EXPIRED"
    );
    assert.equal(runCommandCalls.length, 1);
  });

  it("createMcpServer(enableCommandTools=true) exposes world_run_command with readOnlyHint=false and runs Tier 1 & Tier 2 end-to-end", async () => {
    const mock = new MockDataSource("default");
    const service = new AdvisorService(mock, undefined, { enableCommandTools: true });

    await withMcpClient(service, { enableCommandTools: true }, async (client) => {
      const { tools } = await client.listTools();
      const cmdTool = tools.find((t) => t.name === "world_run_command");
      assert.ok(cmdTool);
      assert.equal((cmdTool.annotations as { readOnlyHint?: boolean } | undefined)?.readOnlyHint, false);

      const tier1 = await client.callTool({
        name: "world_run_command",
        arguments: { command: "/seed" },
      });
      assert.equal(isToolError(tier1), false);
      const tier1Data = parseToolJson(tier1).data as { executed: boolean; tier: string };
      assert.equal(tier1Data.executed, true);
      assert.equal(tier1Data.tier, "safe_whitelist");

      const tier2Req = await client.callTool({
        name: "world_run_command",
        arguments: { command: "/give @p minecraft:iron_ingot 4" },
      });
      assert.equal(isToolError(tier2Req), false);
      const tier2Pending = parseToolJson(tier2Req).data as {
        executed: boolean;
        requiresConfirmation: boolean;
        confirmationToken: string;
      };
      assert.equal(tier2Pending.executed, false);
      assert.equal(tier2Pending.requiresConfirmation, true);

      const tier2Confirm = await client.callTool({
        name: "world_run_command",
        arguments: {
          command: "/give @p minecraft:iron_ingot 4",
          confirmed: true,
          confirmationToken: tier2Pending.confirmationToken,
        },
      });
      assert.equal(isToolError(tier2Confirm), false);
      const tier2Done = parseToolJson(tier2Confirm).data as {
        executed: boolean;
        output?: string[];
      };
      assert.equal(tier2Done.executed, true);
      assert.ok(tier2Done.output?.some((l) => l.includes("minecraft:iron_ingot")));
    });
  });
});

describe("Gate-2 challenger regression probes (#38, #36, #34)", () => {
  it("#38 partial vs sufficient stock on iron_block <-> iron_ingot and compressed_cobblestone <-> cobblestone produces zero craft/uncraft cycles", () => {
    const cycleRecipes: RecipeRecord[] = [
      {
        recipeId: "minecraft:iron_ingot_from_iron_block",
        process: "minecraft:crafting_shapeless",
        inputs: [{ itemId: "minecraft:iron_block", candidates: ["minecraft:iron_block"], amount: 1 }],
        outputs: [{ itemId: "minecraft:iron_ingot", amount: 9 }],
        source: "runtime:RecipeManager",
      },
      {
        recipeId: "minecraft:iron_block",
        process: "minecraft:crafting_shaped",
        inputs: [{ itemId: "minecraft:iron_ingot", candidates: ["minecraft:iron_ingot"], amount: 9 }],
        outputs: [{ itemId: "minecraft:iron_block", amount: 1 }],
        source: "runtime:RecipeManager",
      },
      {
        recipeId: "minecraft:hopper",
        process: "minecraft:crafting_shaped",
        inputs: [
          { itemId: "minecraft:iron_ingot", candidates: ["minecraft:iron_ingot"], amount: 5 },
          { itemId: "minecraft:chest", candidates: ["minecraft:chest"], amount: 1 },
        ],
        outputs: [{ itemId: "minecraft:hopper", amount: 1 }],
        source: "runtime:RecipeManager",
      },
      {
        recipeId: "exdeorum:compressed_cobblestone_1x",
        process: "minecraft:crafting_shaped",
        inputs: [{ itemId: "minecraft:cobblestone", candidates: ["minecraft:cobblestone"], amount: 9 }],
        outputs: [{ itemId: "exdeorum:compressed_cobblestone", amount: 1 }],
        source: "runtime:RecipeManager",
      },
      {
        recipeId: "exdeorum:cobblestone_from_compressed_cobblestone",
        process: "minecraft:crafting_shapeless",
        inputs: [
          {
            itemId: "exdeorum:compressed_cobblestone",
            candidates: ["exdeorum:compressed_cobblestone"],
            amount: 1,
          },
        ],
        outputs: [{ itemId: "minecraft:cobblestone", amount: 9 }],
        source: "runtime:RecipeManager",
      },
      {
        recipeId: "minecraft:dispenser",
        process: "minecraft:crafting_shaped",
        inputs: [
          { itemId: "minecraft:cobblestone", candidates: ["minecraft:cobblestone"], amount: 7 },
          { itemId: "minecraft:bow", candidates: ["minecraft:bow"], amount: 1 },
          { itemId: "minecraft:redstone", candidates: ["minecraft:redstone"], amount: 1 },
        ],
        outputs: [{ itemId: "minecraft:dispenser", amount: 1 }],
        source: "runtime:RecipeManager",
      },
    ];

    // Partial stock: 1x iron_block (9 ingots) < 15 needed for 3 hoppers -> zero cycle, no minecraft:iron_block step
    const partialHopper = calculateBom({
      targetItemId: "minecraft:hopper",
      quantity: 3,
      recipes: cycleRecipes,
      inventory: [
        { itemId: "minecraft:iron_block", count: 1 },
        { itemId: "minecraft:chest", count: 3 },
      ],
    });
    assert.deepEqual(partialHopper.pendingConfirmation, []);
    assert.deepEqual(partialHopper.steps.map((s) => s.recipeId), ["minecraft:hopper"]);
    assert.equal(partialHopper.materials.some((m) => m.reason === "cycle_external"), false);

    // Sufficient stock: 2x iron_block (18 ingots) >= 15 needed -> cleanly unpacks iron_block
    const sufficientHopper = calculateBom({
      targetItemId: "minecraft:hopper",
      quantity: 3,
      recipes: cycleRecipes,
      inventory: [
        { itemId: "minecraft:iron_block", count: 2 },
        { itemId: "minecraft:chest", count: 3 },
      ],
    });
    assert.deepEqual(sufficientHopper.pendingConfirmation, []);
    assert.deepEqual(sufficientHopper.steps.map((s) => s.recipeId), [
      "minecraft:hopper",
      "minecraft:iron_ingot_from_iron_block",
    ]);
    assert.equal(sufficientHopper.surplus["minecraft:iron_ingot"], 3);

    // Partial stock: 1x compressed_cobblestone (9 cobble) < 14 needed for 2 dispensers -> zero cycle
    const partialDispenser = calculateBom({
      targetItemId: "minecraft:dispenser",
      quantity: 2,
      recipes: cycleRecipes,
      inventory: [{ itemId: "exdeorum:compressed_cobblestone", count: 1 }],
    });
    assert.deepEqual(partialDispenser.pendingConfirmation, []);
    assert.deepEqual(partialDispenser.steps.map((s) => s.recipeId), ["minecraft:dispenser"]);
    assert.equal(partialDispenser.materials.some((m) => m.reason === "cycle_external"), false);

    // Sufficient stock: 2x compressed_cobblestone (18 cobble) >= 14 needed -> cleanly unpacks
    const sufficientDispenser = calculateBom({
      targetItemId: "minecraft:dispenser",
      quantity: 2,
      recipes: cycleRecipes,
      inventory: [{ itemId: "exdeorum:compressed_cobblestone", count: 2 }],
    });
    assert.deepEqual(sufficientDispenser.pendingConfirmation, []);
    assert.deepEqual(sufficientDispenser.steps.map((s) => s.recipeId), [
      "minecraft:dispenser",
      "exdeorum:cobblestone_from_compressed_cobblestone",
    ]);
    assert.equal(sufficientDispenser.surplus["minecraft:cobblestone"], 4);
  });

  it("#38 BFS avoids 26+ Tier-1 decoy recipe starvation and still expands after recipeLookup pre-populates recipeCache", async () => {
    const ironTier1Decoys = Array.from(
      { length: 26 },
      (_, idx) => `modded:smelting/iron_${idx}  -> 1x minecraft:iron_ingot  <- 1x modded:iron_blend_${idx}`
    );
    const queriedItems: string[] = [];
    const source = new AimMcpDataSource({
      bridgeMode: "bridge",
      url: "http://127.0.0.1:38122/mcp",
      token: "tok",
      instancePath: "C:\\nonexistent-v04-38-bfs-fix",
      fetchFn: makeStubBridgeFetch({
        onRecipe: (args) => {
          const item = String(args.item ?? "");
          queriedItems.push(item);
          if (item === "minecraft:hopper") {
            return [
              "item: minecraft:hopper",
              "== produced by (1) ==",
              "  minecraft:hopper  -> 1x minecraft:hopper  <- 5x minecraft:iron_ingot + 1x minecraft:chest",
            ].join("\n");
          }
          if (item === "minecraft:iron_ingot") {
            return [
              `item: minecraft:iron_ingot`,
              `== produced by (${ironTier1Decoys.length + 1}) ==`,
              "  minecraft:iron_ingot_from_smelting_raw_iron  -> 1x minecraft:iron_ingot  <- 1x minecraft:raw_iron",
              ...ironTier1Decoys.map((l) => `  ${l}`),
            ].join("\n");
          }
          if (item === "minecraft:chest") {
            return [
              "item: minecraft:chest",
              "== produced by (1) ==",
              "  minecraft:chest  -> 1x minecraft:chest  <- 8x minecraft:oak_planks",
            ].join("\n");
          }
          if (item === "minecraft:oak_planks") {
            return [
              "item: minecraft:oak_planks",
              "== produced by (1) ==",
              "  minecraft:oak_planks  -> 4x minecraft:oak_planks  <- 1x minecraft:oak_log",
            ].join("\n");
          }
          return `item: ${item}\n== produced by (0) ==\n  (none)`;
        },
      }),
    });
    const service = new AdvisorService(source);

    // Pre-populate recipeCache for the root item via recipeLookup before bomCalculate
    const lookupRes = await service.recipeLookup({ itemKey: "minecraft:hopper" });
    assert.equal(lookupRes.data.items.length, 1);

    const bomRes = await service.bomCalculate({
      targetItemId: "minecraft:hopper",
      quantity: 8,
      useVisibleInventory: false,
    });
    assert.deepEqual(bomRes.data.bom.steps.map((s) => s.recipeId), [
      "minecraft:hopper",
      "minecraft:iron_ingot_from_smelting_raw_iron",
      "minecraft:chest",
      "minecraft:oak_planks",
    ]);
    assert.equal(queriedItems.some((q) => q.startsWith("modded:iron_blend_")), false);
  });

  it("#36 AimMcpDataSource.highlightBlocks rejects JSON 'null' payload with AdvisorError(CAPABILITY_UNAVAILABLE)", async () => {
    const source = new AimMcpDataSource({
      bridgeMode: "bridge",
      url: "http://127.0.0.1:38122/mcp",
      token: "tok",
      instancePath: "C:\\nonexistent-v04-36-null",
      fetchFn: makeStubBridgeFetch({
        onHighlight: () => ({ payload: "null" }),
      }),
    });

    await assert.rejects(
      () =>
        source.highlightBlocks({
          action: "highlight",
          dimension: "minecraft:overworld",
          positions: [{ x: 101, y: 64, z: -18 }],
        }),
      (err: unknown) => err instanceof AdvisorError && err.code === "CAPABILITY_UNAVAILABLE"
    );
  });

  it("#34 blocks /execute ... run //publish and enforces CommandTools.java parity (/locate >= 2, double-slash execute, NBSP whitespace)", async () => {
    const mock = new MockDataSource("default");
    const service = new AdvisorService(mock, undefined, { enableCommandTools: true });

    await assert.rejects(
      () => service.worldRunCommand({ command: "/execute as @a run //publish" }),
      (err: unknown) => err instanceof AdvisorError && err.code === "INVALID_ARGUMENT"
    );
    await assert.rejects(
      () => mock.runCommand({ command: "/execute as @a run //publish" }),
      (err: unknown) => err instanceof AdvisorError && err.code === "INVALID_ARGUMENT"
    );
    await assert.rejects(
      () => mock.runCommand({ command: "/execute as @a run /publish" }),
      (err: unknown) => err instanceof AdvisorError && err.code === "INVALID_ARGUMENT"
    );

    const locateBare = await service.worldRunCommand({ command: "/locate" });
    assert.equal(locateBare.data.tier, "confirmation_required");
    assert.equal(locateBare.data.executed, false);

    const cmdToolsSrc = readRepoText("bridge-mod/src/main/java/dev/mineagent/bridge/CommandTools.java");
    assert.match(cmdToolsSrc, /case "locate" -> tokens\.length >= 2;/);
    assert.match(cmdToolsSrc, /split\("\[\\\\s\\\\u00A0\]\+"\)/);
    assert.match(cmdToolsSrc, /Character\.isWhitespace\(ch\) \|\| ch == '\\u00A0'/);
    assert.equal(cmdToolsSrc.includes("RELOAD_COMMAND_TIMEOUT_MS"), true);
    assert.match(cmdToolsSrc, /nested command after 'execute \.\.\. run' must not start with multiple '\/'/);
  });
});

describe("#46/#47 pattern_outputter preview default preferences & multi-route selectedRecipeIds", () => {
  it("keeps unambiguous intermediates (e.g. minecraft:bow) in toEmit and rejects duplicate item route selections", async () => {
    const baseMock = new MockDataSource("default");
    const recipes: RecipeRecord[] = [
      {
        recipeId: "minecraft:dispenser",
        process: "minecraft:crafting_shaped",
        inputs: [
          { itemId: "minecraft:cobblestone", candidates: ["minecraft:cobblestone"], amount: 7 },
          { itemId: "minecraft:bow", candidates: ["minecraft:bow"], amount: 1 },
          { itemId: "minecraft:redstone", candidates: ["minecraft:redstone"], amount: 1 },
        ],
        outputs: [{ itemId: "minecraft:dispenser", amount: 1 }],
        source: "runtime:RecipeManager",
      },
      {
        recipeId: "utilitarian:utility/dispenser",
        process: "minecraft:crafting_shaped",
        inputs: [
          { itemId: "minecraft:cobblestone", candidates: ["minecraft:cobblestone"], amount: 7 },
          { itemId: "minecraft:string", candidates: ["minecraft:string"], amount: 3 },
          { itemId: "minecraft:stick", candidates: ["minecraft:stick"], amount: 3 },
          { itemId: "minecraft:redstone", candidates: ["minecraft:redstone"], amount: 1 },
        ],
        outputs: [{ itemId: "minecraft:dispenser", amount: 1 }],
        source: "runtime:RecipeManager",
      },
      {
        recipeId: "minecraft:bow",
        process: "minecraft:crafting_shaped",
        inputs: [
          { itemId: "minecraft:stick", candidates: ["minecraft:stick"], amount: 3 },
          { itemId: "minecraft:string", candidates: ["minecraft:string"], amount: 3 },
        ],
        outputs: [{ itemId: "minecraft:bow", amount: 1 }],
        source: "runtime:RecipeManager",
      },
      {
        recipeId: "minecraft:stick",
        process: "minecraft:crafting_shaped",
        inputs: [{ itemId: "minecraft:oak_planks", candidates: ["minecraft:oak_planks"], amount: 2 }],
        outputs: [{ itemId: "minecraft:stick", amount: 4 }],
        source: "runtime:RecipeManager",
      },
      {
        recipeId: "minecraft:stick_from_bamboo_item",
        process: "minecraft:crafting_shaped",
        inputs: [{ itemId: "minecraft:bamboo", candidates: ["minecraft:bamboo"], amount: 2 }],
        outputs: [{ itemId: "minecraft:stick", amount: 1 }],
        source: "runtime:RecipeManager",
      },
    ];

    const seenBridgeSelected: Array<string[] | undefined> = [];
    const customSource: GameDataSource = {
      kind: "native_bridge",
      getProfile: async (sessionId) => {
        const p = await baseMock.getProfile(sessionId);
        return {
          ...p,
          data: {
            ...p.data,
            capabilities: [
              ...new Set([
                ...p.data.capabilities,
                "storage.ae2" as const,
                "storage.patterns" as const,
                "storage.pattern_outputter" as const,
              ]),
            ],
          },
        };
      },
      getPlayerContext: (sessionId) => baseMock.getPlayerContext(sessionId),
      queryRecipes: async (input) => {
        const p = await baseMock.getProfile(input.sessionId);
        return {
          worldId: p.worldId,
          sessionId: p.sessionId,
          dataRevision: p.dataRevision,
          source: "native_bridge",
          sampledAt: p.sampledAt,
          data: { items: recipes, unparsedCount: 0, nextCursor: null, coverage: "partial_modded" },
        };
      },
      getInventory: (scope, sessionId, options) => baseMock.getInventory(scope, sessionId, options),
      getQuestProgress: (sessionId) => baseMock.getQuestProgress(sessionId),
      listNetworks: (input) => baseMock.listNetworks!(input),
      readNetworkInventory: (input) => baseMock.readNetworkInventory!(input),
      readNetworkPatterns: async (input) => {
        const p = await baseMock.getProfile(input.sessionId);
        return {
          worldId: p.worldId,
          sessionId: p.sessionId,
          dataRevision: p.dataRevision,
          source: "native_bridge",
          sampledAt: p.sampledAt,
          data: {
            networkKind: "ae2",
            discoveryMode: "nearby",
            patterns: [],
            duplicatePatterns: [],
            pagination: { page: 0, pageSize: 200, totalPatterns: 0, hasMorePages: false },
            coverage: {
              requestedChunks: 1,
              loadedChunks: 1,
              unloadedChunks: 0,
              partialNetworkVisibility: false,
            },
          },
        };
      },
      patternOutputter: async (input) => {
        const p = await baseMock.getProfile(input.sessionId);
        seenBridgeSelected.push(input.selectedRecipeIds);
        // Mirror Ae2PatternBackend.java strict whitelist filtering.
        const whitelist = new Set(input.selectedRecipeIds ?? []);
        const toEmit = (input.candidates ?? []).filter(
          (c) => whitelist.size === 0 || whitelist.has(c.recipeId)
        );
        return {
          worldId: p.worldId,
          sessionId: p.sessionId,
          dataRevision: p.dataRevision,
          source: "native_bridge",
          sampledAt: p.sampledAt,
          data: {
            previewId: "prev-47",
            requiredBlankPatterns: toEmit.length,
            toEmit: toEmit.map((c) => ({ recipeId: c.recipeId })),
            covered: [],
            skipped: [],
          },
        };
      },
    };

    const service = new AdvisorService(customSource, undefined, {
      enablePatternOutputterTools: true,
    });

    // 1. Omitting preferredRecipes (#46) succeeds and surfaces routeSelectionRequired + routeChoices (#47)
    const targetMachine = {
      dimension: "minecraft:overworld",
      x: 112,
      y: 66,
      z: -20,
      networkId: "ae2:minecraft:overworld:112,66,-20",
      targetItemId: "minecraft:dispenser",
      quantity: 1,
    };
    const first = await service.patternOutputter({
      action: "preview",
      ...targetMachine,
    });
    assert.equal(first.data.routeSelectionRequired, true);
    assert.ok(first.data.routeSelectionMessage);
    assert.deepEqual(
      first.data.gapPlan?.routeChoices?.map((c) => c.itemKey).sort(),
      ["minecraft:dispenser", "minecraft:stick"]
    );
    assert.equal(first.data.toEmit?.length, 0);

    // 2. Selecting two options for the same itemKey rejects with INVALID_ARGUMENT
    await assert.rejects(
      () =>
        service.patternOutputter({
          action: "preview",
          ...targetMachine,
          selectedRecipeIds: ["minecraft:stick", "minecraft:stick_from_bamboo_item"],
        }),
      (err: unknown) => err instanceof AdvisorError && err.code === "INVALID_ARGUMENT"
    );

    // 3. Valid selection clears Bridge whitelist filter so unambiguous minecraft:bow is included
    const second = await service.patternOutputter({
      action: "preview",
      ...targetMachine,
      selectedRecipeIds: ["minecraft:stick", "minecraft:dispenser"],
    });
    assert.equal(seenBridgeSelected.at(-1), undefined);
    assert.equal(second.data.requiredBlankPatterns, 3);
    assert.deepEqual(
      second.data.toEmit?.map((e) => e.recipeId),
      ["minecraft:stick", "minecraft:bow", "minecraft:dispenser"]
    );

    // 4. Choosing an alternate option updates toEmit while keeping minecraft:bow
    const third = await service.patternOutputter({
      action: "preview",
      ...targetMachine,
      selectedRecipeIds: ["minecraft:stick_from_bamboo_item", "minecraft:dispenser"],
    });
    assert.equal(third.data.requiredBlankPatterns, 3);
    assert.deepEqual(
      third.data.toEmit?.map((e) => e.recipeId),
      ["minecraft:stick_from_bamboo_item", "minecraft:bow", "minecraft:dispenser"]
    );
  });
});
