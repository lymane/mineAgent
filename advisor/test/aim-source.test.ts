import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  AIM_CLIENT_UI_TOOLS,
  AIM_READ_ONLY_TOOLS,
  AimMcpDataSource,
  hexQuestIdToSignedLongString,
  inspectLatestLogTail,
  parseAimInventoryText,
  parseAimQuestsText,
  parseAimRecipeText,
  parseFtbQuestSnbt,
} from "../src/aim-mcp-data-source.js";
import { AdvisorService } from "../src/advisor-service.js";
import { computeWorkspaceId } from "../src/workspace.js";

describe("AimMcpDataSource parsers and helpers", () => {
  it("parses mc_inventory output and aggregates duplicate stacks", () => {
    const sample = [
      "player=half selected=1",
      'slot0: minecraft:torch x1 ("火把")',
      'slot1: exdeorum:wooden_watering_can x1 ("木洒水壶")',
      'slot2: minecraft:torch x3 ("火把")',
    ].join("\n");

    const parsed = parseAimInventoryText(sample);
    assert.equal(parsed.playerName, "half");
    assert.equal(parsed.selectedSlot, 1);
    assert.equal(parsed.slots.get(1)?.itemId, "exdeorum:wooden_watering_can");
    assert.equal(parsed.slots.get(1)?.displayName, "木洒水壶");

    const torch = parsed.items.find((i) => i.itemId === "minecraft:torch");
    assert.equal(torch?.count, 4);
  });

  it("parses mc_recipe output including KubeJS overrides and incomplete modded recipes", () => {
    const sample = [
      "item: kubejs:universal_press",
      "== produced by (2) ==",
      "  allthemods:universal_press  -> 1x kubejs:universal_press  <- 1x megacells:sky_steel_ingot + 1x ae2:silicon_press + 1x megacells:sky_steel_ingot + (empty)",
      "  extendedae:slicing/universal_press  -> 1x kubejs:universal_press",
      "== used as ingredient by (1) ==",
      "  foo:bar  [minecraft:crafting]  -> 1x foo:baz",
    ].join("\n");

    const { recipes, unparsedCount } = parseAimRecipeText(sample);
    assert.equal(recipes.length, 2);
    assert.equal(unparsedCount, 1);

    const kjs = recipes[0]!;
    assert.equal(kjs.recipeId, "allthemods:universal_press");
    assert.equal(kjs.source, "runtime:RecipeManager (modpack/KubeJS)");
    assert.equal(kjs.incomplete, undefined);
    const steel = kjs.inputs.find((i) => i.itemId === "megacells:sky_steel_ingot");
    assert.equal(steel?.amount, 2);

    const ext = recipes[1]!;
    assert.equal(ext.recipeId, "extendedae:slicing/universal_press");
    assert.equal(ext.incomplete, true);
  });

  it("converts 64-bit hex FTB Quest IDs to exact signed Java long strings and merges SNBT dependencies", () => {
    assert.equal(hexQuestIdToSignedLongString("3BC0A50886A3222B"), "4305622699803353643");
    // High bit set -> negative signed 64-bit long
    assert.equal(hexQuestIdToSignedLongString("8000000000000000"), "-9223372036854775808");

    const snbt = `{
      quests: [
        {
          id: "3BC0A50886A3222B"
          tasks: [{ id: "33218EFDD498E9DB" type: "dimension" }]
        }
        {
          dependencies: ["3BC0A50886A3222B"]
          dependency_requirement: "one_completed"
          id: "3708A4780ACEB34E"
          tasks: [{ id: "52BB142F044075B4" type: "checkmark" }]
        }
      ]
    }`;
    const meta = parseFtbQuestSnbt(snbt);
    const childId = hexQuestIdToSignedLongString("3708A4780ACEB34E")!;
    assert.equal(meta.get(childId)?.dependencyMode, "any");
    assert.deepEqual(meta.get(childId)?.dependencies, ["4305622699803353643"]);

    const questsText = [
      "team: half#00000000 (00000000-0000-3004-998f-501a96e032a9)",
      "== &fWelcome  [id=6557354777333755554]  1/2 completed ==",
      "  [x] &dWelcome to ATM10  id=4305622699803353643  tasks=1",
      `  [ ] Next Step  id=${childId}  tasks=1`,
    ].join("\n");

    const progress = parseAimQuestsText(questsText, meta);
    assert.equal(progress.teamName, "half#00000000");
    assert.equal(progress.nodes.length, 2);
    assert.equal(progress.nodes[1]?.unlocked, true);
    assert.equal(progress.nodes[1]?.dependencyMode, "any");
    assert.deepEqual(progress.nodes[1]?.dependencies, ["4305622699803353643"]);
  });

  it("detects Open-to-LAN and /reload only after the most recent world load", () => {
    const oldLanThenReloadedWorld = [
      "[Server thread/INFO]: Starting integrated minecraft server version 1.21.1",
      "[Server thread/INFO]: Started serving on 54321",
      "[Server thread/INFO]: Starting integrated minecraft server version 1.21.1",
      "[Server thread/INFO] [mcagent/]: [mcagent] world loaded: minecraft:overworld",
      "[Server thread/INFO]: Reloading!",
    ].join("\n");

    const info1 = inspectLatestLogTail(oldLanThenReloadedWorld);
    assert.equal(info1.openToLan, false);
    assert.equal(info1.reloadCount, 1);

    const activeLan = [
      "[Server thread/INFO] [mcagent/]: [mcagent] world loaded: minecraft:overworld",
      "[Render thread/INFO]: Local game hosted on port 61234",
    ].join("\n");
    const info2 = inspectLatestLogTail(activeLan);
    assert.equal(info2.openToLan, true);
  });

  it("isolates same-path recreated worlds when saveFingerprint changes", () => {
    const w1 = computeWorkspaceId({
      instancePath: "E:\\mc\\atm10sky",
      savePath: "E:\\mc\\atm10sky\\saves\\New World",
      saveFingerprint: "seed=111;birth=1700000000",
    });
    const w1Restart = computeWorkspaceId({
      instancePath: "E:\\mc\\atm10sky",
      savePath: "E:\\mc\\atm10sky\\saves\\New World",
      saveFingerprint: "seed=111;birth=1700000000",
    });
    const wRecreated = computeWorkspaceId({
      instancePath: "E:\\mc\\atm10sky",
      savePath: "E:\\mc\\atm10sky\\saves\\New World",
      saveFingerprint: "seed=222;birth=1700000500",
    });

    assert.equal(w1, w1Restart);
    assert.notEqual(w1, wRecreated);
  });

  it("enforces read-only allow-list and serves live AimMcpDataSource calls over mocked fetch", async () => {
    assert.equal(AIM_READ_ONLY_TOOLS.has("mc_command"), false);
    assert.equal(AIM_READ_ONLY_TOOLS.has("mc_set_block"), false);
    assert.equal(AIM_READ_ONLY_TOOLS.has("mc_status"), true);

    let activeSession = "live-session-1";
    let multiPlayer = false;

    const fakeFetch: typeof fetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        id?: number;
        method?: string;
        params?: { name?: string; arguments?: Record<string, unknown> };
      };

      if (body.method === "initialize") {
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: {} }), {
          status: 200,
          headers: { "mcp-session-id": "mcp-sid-1" },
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
            result: { tools: [{ name: "mc_status" }, { name: "mc_inventory" }, { name: "mc_recipe" }, { name: "mc_quests" }] },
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
              result: {
                content: [
                  {
                    type: "text",
                    text: JSON.stringify({
                      dist: "client",
                      running: true,
                      version: "1.21.1",
                      playerCount: multiPlayer ? 2 : 1,
                      world: "minecraft:overworld",
                      worldSessionId: activeSession,
                      saveFolder: "TestWorld",
                      players: [{ name: "half", uuid: "u-1", dim: "minecraft:overworld", x: 10, y: 64, z: -5 }],
                      client: { worldLoaded: true, screen: "" },
                      bridge: { mod: "0.5.0-rc.3", port: 38121, dist: "client", allowCommands: false, allowWrite: false },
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
                      bridgeVersion: "0.5.0-rc.3",
                      mods: [{ id: "neoforge", version: "21.1.265" }, { id: "ftbquests", version: "2101.1.30" }],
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
              result: { content: [{ type: "text", text: 'player=half selected=0\nslot0: minecraft:iron_ingot x5 ("铁锭")\n' }] },
            }),
            { status: 200 }
          );
        }
      }
      return new Response("not found", { status: 404 });
    };

    const source = new AimMcpDataSource({
      url: "http://127.0.0.1:38121/mcp",
      token: "test-token",
      instancePath: "C:\\nonexistent-instance-for-unit-test",
      fetchFn: fakeFetch,
    });
    const service = new AdvisorService(source);

    const profile = await service.packGetProfile();
    assert.equal(profile.source, "aim_mcp");
    assert.equal(profile.sessionId, "live-session-1");
    assert.equal(profile.data.loader, "neoforge");
    assert.equal(profile.data.loaderVersion, "21.1.265");

    const ctx = await service.worldGetPlayerContext(profile.sessionId);
    assert.equal(ctx.data.mainHand?.itemId, "minecraft:iron_ingot");

    // Simulate world restart -> session expires
    activeSession = "live-session-2";
    await assert.rejects(() => service.worldGetPlayerContext("live-session-1"), /SESSION_EXPIRED|no longer active/);

    // Simulate LAN / multiplayer -> NOT_SINGLEPLAYER
    multiPlayer = true;
    await assert.rejects(() => service.packGetProfile(), /LAN|singleplayer/);
  });

  it("reads direct openToLan, dataRevision, and lookingAt from MineAgent Bridge status and pushes JEI bookmarks", async () => {
    assert.equal(AIM_CLIENT_UI_TOOLS.has("mc_jei_bookmark"), true);
    assert.equal(AIM_CLIENT_UI_TOOLS.has("mc_command"), false);

    let openToLan = false;
    let dataRevision = 3;
    let exposeJeiTool = true;
    let lastBookmarkArgs: Record<string, unknown> | null = null;

    const fakeFetch: typeof fetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        id?: number;
        method?: string;
        params?: { name?: string; arguments?: Record<string, unknown> };
      };

      if (body.method === "initialize") {
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: {} }), {
          status: 200,
          headers: { "mcp-session-id": "bridge-sid-1" },
        });
      }
      if (body.method === "notifications/initialized") {
        return new Response("", { status: 202 });
      }
      if (body.method === "tools/list") {
        const tools = [
          { name: "mc_status" },
          { name: "mc_inventory" },
          { name: "mc_recipe" },
          { name: "mc_knowledge" },
          ...(exposeJeiTool ? [{ name: "mc_jei_bookmark" }] : []),
        ];
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { tools } }), { status: 200 });
      }
      if (body.method === "tools/call") {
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
                      version: "1.21.1",
                      playerCount: 1,
                      openToLan,
                      dataRevision,
                      world: "minecraft:overworld",
                      worldSessionId: "bridge-session-1",
                      saveFolder: "BridgeWorld",
                      players: [{ name: "half", uuid: "u-1", dim: "minecraft:overworld", x: 1, y: 2, z: 3 }],
                      client: {
                        worldLoaded: true,
                        screen: null,
                        lookingAt: { blockId: "minecraft:furnace", x: 1, y: 2, z: 4 },
                      },
                      bridge: { mod: "0.2.0", port: 38122, dist: "client", allowCommands: false, allowWrite: false, allowJeiBookmarks: true },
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
                      mods: [{ id: "neoforge", version: "21.1.265" }, { id: "jei", version: "19.64.0.455" }],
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
              result: { content: [{ type: "text", text: "player=half selected=0\n" }] },
            }),
            { status: 200 }
          );
        }
        if (name === "mc_jei_bookmark") {
          lastBookmarkArgs = body.params?.arguments ?? {};
          const fallback = lastBookmarkArgs.recipeId === "missing:recipe" && Boolean(lastBookmarkArgs.itemId);
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: body.id,
              result: {
                content: [
                  {
                    type: "text",
                    text: JSON.stringify({
                      ok: true,
                      action: lastBookmarkArgs.action,
                      applied: true,
                      alreadyPresent: false,
                      targetKind: fallback ? "item" : "recipe",
                      resolvedId: fallback ? lastBookmarkArgs.itemId : lastBookmarkArgs.recipeId,
                      recipeType: fallback ? undefined : "minecraft:crafting",
                      fallbackToItem: fallback,
                      ...(fallback ? { note: "fallback to item" } : {}),
                    }),
                  },
                ],
              },
            }),
            { status: 200 }
          );
        }
      }
      return new Response("not found", { status: 404 });
    };

    const source = new AimMcpDataSource({
      url: "http://127.0.0.1:38122/mcp",
      token: "test-token",
      instancePath: "C:\\nonexistent-instance-for-unit-test",
      fetchFn: fakeFetch,
    });
    const service = new AdvisorService(source, undefined, { enableClientUiTools: true });

    const profile = await service.packGetProfile();
    assert.equal(profile.dataRevision, 3);
    assert.equal(profile.data.capabilities.includes("ui.jei_bookmark"), true);

    const player = await service.worldGetPlayerContext(profile.sessionId);
    assert.deepEqual(player.data.lookingAt, { blockId: "minecraft:furnace", x: 1, y: 2, z: 4 });

    const pushed = await service.uiJeiBookmark({
      action: "add",
      recipeId: "allthemods:universal_press",
      itemId: "kubejs:universal_press",
      sessionId: profile.sessionId,
    });
    assert.equal(pushed.data.ok, true);
    assert.equal(pushed.data.targetKind, "recipe");
    assert.equal(pushed.data.resolvedId, "allthemods:universal_press");
    const recordedArgs = lastBookmarkArgs as Record<string, unknown> | null;
    assert.equal(recordedArgs?.action, "add");

    const fallback = await service.uiJeiBookmark({
      action: "add",
      recipeId: "missing:recipe",
      itemId: "kubejs:universal_press",
      sessionId: profile.sessionId,
    });
    assert.equal(fallback.data.fallbackToItem, true);
    assert.equal(fallback.data.targetKind, "item");

    // Simulate direct openToLan=true -> NOT_SINGLEPLAYER
    openToLan = true;
    await assert.rejects(
      () => service.uiJeiBookmark({ action: "add", itemId: "minecraft:iron_ingot" }),
      /LAN|singleplayer/
    );
    openToLan = false;
    dataRevision = 4;

    // Simulate upstream without mc_jei_bookmark (e.g. legacy AIM or pack without JEI)
    exposeJeiTool = false;
    const legacySource = new AimMcpDataSource({
      url: "http://127.0.0.1:38122/mcp",
      token: "test-token",
      instancePath: "C:\\nonexistent-instance-for-unit-test",
      fetchFn: fakeFetch,
    });
    const legacyService = new AdvisorService(legacySource, undefined, { enableClientUiTools: true });
    await assert.rejects(
      () => legacyService.uiJeiBookmark({ action: "add", itemId: "minecraft:iron_ingot" }),
      /CAPABILITY_UNAVAILABLE|does not expose mc_jei_bookmark/
    );
  });
});
