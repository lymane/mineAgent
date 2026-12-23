import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { AdvisorService } from "../src/advisor-service.js";
import { AimMcpDataSource } from "../src/aim-mcp-data-source.js";
import type { BlockInspectResult, PlayerEquipmentSnapshot } from "../src/contracts.js";
import { AdvisorError } from "../src/errors.js";
import { createMcpServer } from "../src/mcp-server.js";
import { MockDataSource } from "../src/mock-data-source.js";

function readM4Json<T>(name: string): T {
  return JSON.parse(readFileSync(new URL(`../../test/fixtures/m4/${name}`, import.meta.url), "utf8")) as T;
}

function readM4Text(name: string): string {
  return readFileSync(new URL(`../../test/fixtures/m4/${name}`, import.meta.url), "utf8");
}

function readM5Json<T>(name: string): T {
  return JSON.parse(readFileSync(new URL(`../../test/fixtures/m5/${name}`, import.meta.url), "utf8")) as T;
}

function makeBridgeFetch(opts: {
  serverName?: string;
  statusJson: Record<string, unknown>;
  tools: Array<{ name: string }>;
  equipment?: PlayerEquipmentSnapshot;
  onInspect?: (args: Record<string, unknown>) => BlockInspectResult;
}): typeof fetch {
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
        { status: 200, headers: { "mcp-session-id": "m5-sid" } }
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
          JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: JSON.stringify(opts.statusJson) }] } }),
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
      if (name === "mc_equipment") {
        return new Response(
          JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: JSON.stringify(opts.equipment) }] } }),
          { status: 200 }
        );
      }
      if (name === "mc_inspect_block") {
        const res = opts.onInspect?.(args) ?? readM5Json<BlockInspectResult>("inspect-no-target.json");
        return new Response(
          JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: JSON.stringify(res) }] } }),
          { status: 200 }
        );
      }
    }
    return new Response("not found", { status: 404 });
  };
}

async function withMcp(service: AdvisorService, fn: (client: Client) => Promise<void>) {
  const server = createMcpServer(service);
  const client = new Client({ name: "m5-test-client", version: "0.2.0" });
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

describe("M5.1 crosshair target & coordinate validation", () => {
  it("passes face and dimension on lookingAt and handles miss, removal, unloaded chunk, and arg validation", async () => {
    const baseStatus = readM4Json<Record<string, unknown>>("bridge-status-normal.json");
    const statusWithFace = {
      ...baseStatus,
      client: {
        ...(baseStatus.client as Record<string, unknown>),
        lookingAt: {
          blockId: "minecraft:furnace",
          x: 102,
          y: 64,
          z: -18,
          face: "north",
          dimension: "minecraft:overworld",
        },
      },
    };
    const tools = [
      { name: "mc_status" },
      { name: "mc_knowledge" },
      { name: "mc_inventory" },
      { name: "mc_equipment" },
      { name: "mc_inspect_block" },
    ];
    const equipment = readM5Json<PlayerEquipmentSnapshot>("equipment-player-a.json");
    const seenArgs: Array<Record<string, unknown>> = [];

    const source = new AimMcpDataSource({
      bridgeMode: "bridge",
      url: "http://127.0.0.1:38122/mcp",
      token: "tok",
      instancePath: "C:\\nonexistent-m5",
      fetchFn: makeBridgeFetch({
        statusJson: statusWithFace,
        tools,
        equipment,
        onInspect: (args) => {
          seenArgs.push(args);
          if (args.x === undefined) return readM5Json<BlockInspectResult>("inspect-no-target.json");
          if (args.expectedBlockId === "minecraft:furnace") {
            return readM5Json<BlockInspectResult>("inspect-block-removed.json");
          }
          return readM5Json<BlockInspectResult>("inspect-furnace-no-fuel.json");
        },
      }),
    });
    const service = new AdvisorService(source);

    const profile = await service.packGetProfile();
    assert.ok(profile.data.capabilities.includes("world.inspect_block"));
    assert.ok(profile.data.capabilities.includes("player.equipment"));

    const ctx = await service.worldGetPlayerContext(profile.sessionId);
    assert.deepEqual(ctx.data.lookingAt, {
      blockId: "minecraft:furnace",
      x: 102,
      y: 64,
      z: -18,
      face: "north",
      dimension: "minecraft:overworld",
    });

    const miss = await service.worldInspectBlock({ sessionId: profile.sessionId });
    assert.equal(miss.data.targetFound, false);
    assert.equal(miss.data.reason, "no_block_targeted");

    const removed = await service.worldInspectBlock({
      sessionId: profile.sessionId,
      x: 102,
      y: 64,
      z: -18,
      expectedBlockId: "minecraft:furnace",
    });
    assert.equal(removed.data.targetFound, false);
    assert.equal(removed.data.reason, "block_removed");
    assert.equal(removed.data.resampled, true);

    // Negative integer coordinates must be accepted by both service and MCP server.
    await withMcp(service, async (client) => {
      const negRes = await client.callTool({
        name: "world_inspect_block",
        arguments: { x: -5, y: 64, z: -18, dimension: "minecraft:overworld" },
      });
      assert.equal("isError" in negRes && negRes.isError, false);
      assert.equal(seenArgs.at(-1)?.x, -5);
      assert.equal(seenArgs.at(-1)?.z, -18);

      // Partial coordinates and non-integer coordinates fail with INVALID_ARGUMENT.
      for (const badArgs of [{ x: 1 }, { x: 1, y: 2 }, { x: 1.5, y: 64, z: -18 }, { dimension: "   " }]) {
        const res = await client.callTool({ name: "world_inspect_block", arguments: badArgs });
        assert.equal("isError" in res && res.isError, true);
        assert.equal((parseJson(res).error as { code?: string })?.code, "INVALID_ARGUMENT");
      }
    });

    // Unloaded chunk & replaced block on MockDataSource.
    const mock = new MockDataSource("default");
    const mockSvc = new AdvisorService(mock);
    const unloaded = await mockSvc.worldInspectBlock({ x: 999, y: 64, z: 999 });
    assert.equal(unloaded.data.targetFound, false);
    assert.equal(unloaded.data.loaded, false);
    assert.equal(unloaded.data.reason, "chunk_unloaded");
  });
});

describe("M5.2 generic capabilities & M5.3 vanilla machines", () => {
  it("supports deduplicated + unverified distinct views, fluids, energy, and locked container skip", async () => {
    const statusJson = readM4Json<Record<string, unknown>>("bridge-status-normal.json");
    const tools = [
      { name: "mc_status" },
      { name: "mc_knowledge" },
      { name: "mc_inventory" },
      { name: "mc_inspect_block" },
    ];
    const source = new AimMcpDataSource({
      bridgeMode: "bridge",
      url: "http://127.0.0.1:38122/mcp",
      token: "tok",
      instancePath: "C:\\nonexistent-m5",
      fetchFn: makeBridgeFetch({
        statusJson,
        tools,
        onInspect: (args) => {
          if (args.x === 110) return readM5Json<BlockInspectResult>("inspect-modded-multiview.json");
          if (args.x === 106) return readM5Json<BlockInspectResult>("inspect-locked-skipped.json");
          if (args.x === 101 || args.x === 102) return readM5Json<BlockInspectResult>("inspect-double-chest.json");
          if (args.x === 104) return readM5Json<BlockInspectResult>("inspect-hopper-locked.json");
          if (args.x === 105) return readM5Json<BlockInspectResult>("inspect-dispenser.json");
          return readM5Json<BlockInspectResult>("inspect-furnace-no-fuel.json");
        },
      }),
    });
    const service = new AdvisorService(source);

    const modded = await service.worldInspectBlock({ x: 110, y: 64, z: -18 });
    assert.deepEqual(modded.data.capabilities, ["items", "fluids", "energy"]);
    assert.equal(modded.data.itemViews.length, 2);
    assert.equal(modded.data.itemViews[0]?.relation, "deduplicated");
    assert.equal(modded.data.itemViews[1]?.relation, "unverified_distinct");
    assert.equal(modded.data.fluidViews[0]?.tanks[0]?.fluidId, "minecraft:water");
    assert.equal(modded.data.energyViews[0]?.stored, 25000);

    const locked = await service.worldInspectBlock({ x: 106, y: 64, z: -18 });
    assert.equal(locked.data.skipped, true);
    assert.equal(locked.data.skipReason, "locked_container");
    assert.equal(locked.data.itemViews.length, 0);

    const furnace = await service.worldInspectBlock();
    assert.equal(furnace.data.machine?.kind, "furnace");
    assert.equal(furnace.data.machine?.fuel, null);
    assert.equal(furnace.data.machine?.burnTimeRemaining, 0);
    assert.equal(furnace.data.machine?.burnTimeTotal, null); // missing field stays null (unknown)

    const hopper = await service.worldInspectBlock({ x: 104, y: 64, z: -18 });
    assert.equal(hopper.data.machine?.kind, "hopper");
    assert.equal(hopper.data.machine?.enabled, false);
    assert.equal(hopper.data.machine?.redstoneLocked, true);

    const dispenser = await service.worldInspectBlock({ x: 105, y: 64, z: -18 });
    assert.equal(dispenser.data.machine?.kind, "dispenser");
    assert.equal(dispenser.data.machine?.facing, "north");
    assert.equal(dispenser.data.machine?.triggered, false);
  });

  it("returns identical canonical total from both halves of a double chest and distinguishes adjacent machines", async () => {
    const mock = new MockDataSource("default");
    const service = new AdvisorService(mock);

    const left = await service.worldInspectBlock({ x: 101, y: 64, z: -18 });
    const right = await service.worldInspectBlock({ x: 102, y: 64, z: -18 });
    assert.equal(left.data.machine?.kind, "double_chest");
    assert.equal(right.data.machine?.kind, "double_chest");
    assert.equal(left.data.itemViews[0]?.canonicalId, right.data.itemViews[0]?.canonicalId);
    assert.deepEqual(left.data.itemViews[0]?.items, [{ itemId: "minecraft:iron_ingot", count: 16 }]);
    assert.deepEqual(right.data.itemViews[0]?.items, [{ itemId: "minecraft:iron_ingot", count: 16 }]);
    assert.deepEqual(left.data.machine?.doubleChest?.halves, right.data.machine?.doubleChest?.halves);

    // Consecutive inspection of two adjacent machines (hopper & dispenser).
    const hopper = await service.worldInspectBlock({ x: 104, y: 64, z: -18 });
    const dispenser = await service.worldInspectBlock({ x: 105, y: 64, z: -18 });
    assert.equal(hopper.data.machine?.kind, "hopper");
    assert.equal(dispenser.data.machine?.kind, "dispenser");
  });
});

describe("M5.4 equipment & legacy AIM backwards compatibility", () => {
  it("distinguishes empty, non-damageable, unbreakable, damageable+enchanted, and mainhand hotbar reference", async () => {
    const statusJson = readM4Json<Record<string, unknown>>("bridge-status-normal.json");
    const equipment = readM5Json<PlayerEquipmentSnapshot>("equipment-player-a.json");
    const source = new AimMcpDataSource({
      bridgeMode: "bridge",
      url: "http://127.0.0.1:38122/mcp",
      token: "tok",
      instancePath: "C:\\nonexistent-m5",
      fetchFn: makeBridgeFetch({
        statusJson,
        tools: [
          { name: "mc_status" },
          { name: "mc_knowledge" },
          { name: "mc_inventory" },
          { name: "mc_equipment" },
          { name: "mc_inspect_block" },
        ],
        equipment,
      }),
    });
    const service = new AdvisorService(source);

    const ctx = await service.worldGetPlayerContext();
    const inv = await service.storageGetInventory("player_inventory", ctx.sessionId);
    assert.equal(ctx.data.equipment?.available, true);

    const bySlot = new Map(ctx.data.equipment?.slots.map((s) => [s.slot, s]));
    assert.equal(bySlot.get("mainhand")?.referencesHotbarSlot, true);
    assert.equal(bySlot.get("mainhand")?.hotbarSlot, 0);
    assert.equal(bySlot.get("mainhand")?.item?.damageable, false);
    assert.equal(inv.data.items.find((i) => i.itemId === "minecraft:iron_ingot")?.count, 5);
    assert.equal(bySlot.get("offhand")?.status, "empty");
    assert.equal(bySlot.get("feet")?.status, "empty");
    assert.equal(bySlot.get("head")?.item?.remainingDurability, 323);
    assert.deepEqual(bySlot.get("head")?.item?.enchantments, [{ id: "minecraft:protection", level: 4 }]);
    assert.equal(bySlot.get("chest")?.item?.remainingDurability, 25);
    assert.equal(bySlot.get("legs")?.item?.unbreakable, true);
    assert.equal(bySlot.get("legs")?.item?.damageable, false);
  });

  it("keeps legacy AIM backwards compatible (CAPABILITY_UNAVAILABLE for block inspect, unreadable equipment)", async () => {
    const legacyStatus = readM4Json<Record<string, unknown>>("aim-legacy-status.json");
    const legacyTools = readM4Json<Array<{ name: string }>>("tools-list-legacy-aim.json");
    const source = new AimMcpDataSource({
      bridgeMode: "aim",
      url: "http://127.0.0.1:38121/mcp",
      token: "tok",
      instancePath: "C:\\nonexistent-m5",
      fetchFn: makeBridgeFetch({
        serverName: "agentinminecraft",
        statusJson: legacyStatus,
        tools: legacyTools,
      }),
    });
    const service = new AdvisorService(source);

    const profile = await service.packGetProfile();
    assert.equal(profile.data.capabilities.includes("world.inspect_block"), false);
    assert.equal(profile.data.capabilities.includes("player.equipment"), false);

    const ctx = await service.worldGetPlayerContext(profile.sessionId);
    assert.equal(ctx.data.equipment?.available, false);
    assert.equal(ctx.data.equipment?.slots.every((s) => s.status === "unreadable"), true);

    await assert.rejects(
      () => service.worldInspectBlock({ sessionId: profile.sessionId }),
      (err: unknown) => err instanceof AdvisorError && err.code === "CAPABILITY_UNAVAILABLE"
    );

    await withMcp(service, async (client) => {
      const res = await client.callTool({ name: "world_inspect_block", arguments: {} });
      assert.equal("isError" in res && res.isError, true);
      assert.equal((parseJson(res).error as { code?: string })?.code, "CAPABILITY_UNAVAILABLE");
    });
  });
});

describe("M5 review fixes (R1-R5)", () => {
  it("M5-R1: rejects conflicting/stale crosshair dimension and out-of-range crosshair, keeps coordinate queries working", async () => {
    const mock = new MockDataSource("default");
    const mockSvc = new AdvisorService(mock);

    const mockMismatch = await mockSvc.worldInspectBlock({ dimension: "minecraft:the_nether" });
    assert.equal(mockMismatch.data.targetFound, false);
    assert.equal(mockMismatch.data.reason, "crosshair_dimension_mismatch");
    assert.equal(mockMismatch.data.sameDimension, false);
    assert.equal(mockMismatch.data.distance, null);
    assert.equal(mockMismatch.data.machine, null);

    const statusJson = readM4Json<Record<string, unknown>>("bridge-status-normal.json");
    const tools = [
      { name: "mc_status" },
      { name: "mc_knowledge" },
      { name: "mc_inventory" },
      { name: "mc_inspect_block" },
    ];
    const source = new AimMcpDataSource({
      bridgeMode: "bridge",
      url: "http://127.0.0.1:38122/mcp",
      token: "tok",
      instancePath: "C:\\nonexistent-m5",
      fetchFn: makeBridgeFetch({
        statusJson,
        tools,
        onInspect: (args) => {
          if (args.x === undefined && args.dimension === "minecraft:the_nether") {
            return {
              targetSource: "crosshair",
              targetFound: false,
              reason: "crosshair_dimension_mismatch",
              message: "Requested dimension conflicts with crosshair.",
              dimension: "minecraft:overworld",
              position: { x: 102, y: 64, z: -18 },
              face: "north",
              sameDimension: false,
              distance: null,
              loaded: false,
              blockId: null,
              capabilities: [],
              itemViews: [],
              fluidViews: [],
              energyViews: [],
              machine: null,
            };
          }
          if (args.x === undefined && args.expectedBlockId === "stale") {
            return {
              targetSource: "crosshair",
              targetFound: false,
              reason: "crosshair_stale_dimension",
              message: "Crosshair stale after dimension change.",
              dimension: "minecraft:the_nether",
              position: { x: 10, y: 64, z: 10 },
              face: "up",
              sameDimension: false,
              distance: null,
              loaded: false,
              blockId: null,
              capabilities: [],
              itemViews: [],
              fluidViews: [],
              energyViews: [],
              machine: null,
            };
          }
          if (args.x === undefined && args.expectedBlockId === "far") {
            return {
              targetSource: "crosshair",
              targetFound: false,
              reason: "crosshair_out_of_range",
              message: "Crosshair target is out of block interaction range.",
              dimension: "minecraft:overworld",
              position: { x: 120, y: 64, z: -18 },
              face: "north",
              sameDimension: true,
              distance: 20.5,
              loaded: true,
              blockId: null,
              capabilities: [],
              itemViews: [],
              fluidViews: [],
              energyViews: [],
              machine: null,
            };
          }
          return readM5Json<BlockInspectResult>("inspect-furnace-no-fuel.json");
        },
      }),
    });
    const svc = new AdvisorService(source);

    const conflict = await svc.worldInspectBlock({ dimension: "minecraft:the_nether" });
    assert.equal(conflict.data.targetFound, false);
    assert.equal(conflict.data.reason, "crosshair_dimension_mismatch");
    assert.equal(conflict.data.machine, null);

    const staleDim = await svc.worldInspectBlock({ expectedBlockId: "stale" });
    assert.equal(staleDim.data.targetFound, false);
    assert.equal(staleDim.data.reason, "crosshair_stale_dimension");
    assert.equal(staleDim.data.sameDimension, false);

    const far = await svc.worldInspectBlock({ expectedBlockId: "far" });
    assert.equal(far.data.targetFound, false);
    assert.equal(far.data.reason, "crosshair_out_of_range");
    assert.equal(far.data.sameDimension, true);

    // Explicit coordinate query still succeeds.
    const coordOk = await svc.worldInspectBlock({ x: 102, y: 64, z: -18, dimension: "minecraft:overworld" });
    assert.equal(coordOk.data.targetFound, true);
    assert.equal(coordOk.data.machine?.kind, "furnace");
  });

  it("M5-R2: keeps distinct equal-count item, fluid, and energy views separate with warnings", async () => {
    const statusJson = readM4Json<Record<string, unknown>>("bridge-status-normal.json");
    const tools = [
      { name: "mc_status" },
      { name: "mc_knowledge" },
      { name: "mc_inventory" },
      { name: "mc_inspect_block" },
    ];
    const distinctMulti: BlockInspectResult = {
      targetSource: "coordinates",
      targetFound: true,
      reason: null,
      message: null,
      dimension: "minecraft:overworld",
      position: { x: 112, y: 64, z: -18 },
      face: null,
      sameDimension: true,
      distance: 11.5,
      loaded: true,
      blockId: "modpack:dual_io_machine",
      blockName: "Dual IO Machine",
      hasBlockEntity: true,
      resampled: false,
      skipped: false,
      capabilities: ["items", "fluids", "energy"],
      itemViews: [
        {
          source: "item_handler",
          relation: "primary",
          sides: ["north"],
          totalSlots: 1,
          occupiedSlots: 1,
          items: [{ itemId: "minecraft:diamond_sword", count: 1, componentsKey: "sharp5" }],
          slots: [{ slot: 0, itemId: "minecraft:diamond_sword", count: 1, componentsKey: "sharp5" }],
        },
        {
          source: "item_handler",
          relation: "unverified_distinct",
          sides: ["south"],
          totalSlots: 1,
          occupiedSlots: 1,
          items: [{ itemId: "minecraft:diamond_sword", count: 1, componentsKey: "smite5" }],
          slots: [{ slot: 0, itemId: "minecraft:diamond_sword", count: 1, componentsKey: "smite5" }],
        },
      ],
      fluidViews: [
        {
          source: "fluid_handler",
          relation: "primary",
          sides: ["east"],
          tanks: [{ tank: 0, fluidId: "minecraft:water", amount: 4000, capacity: 8000 }],
        },
        {
          source: "fluid_handler",
          relation: "unverified_distinct",
          sides: ["west"],
          tanks: [{ tank: 0, fluidId: "minecraft:water", amount: 4000, capacity: 8000 }],
        },
      ],
      energyViews: [
        {
          source: "energy_storage",
          relation: "primary",
          sides: ["up"],
          stored: 25000,
          capacity: 100000,
          canExtract: false,
          canReceive: true,
        },
        {
          source: "energy_storage",
          relation: "unverified_distinct",
          sides: ["down"],
          stored: 25000,
          capacity: 100000,
          canExtract: true,
          canReceive: false,
        },
      ],
      machine: { kind: "generic_container" },
      warnings: [
        "Multiple distinct item capability views were detected across sides; their backing relationship is unverified, so totals across views are not merged.",
      ],
    };

    const source = new AimMcpDataSource({
      bridgeMode: "bridge",
      url: "http://127.0.0.1:38122/mcp",
      token: "tok",
      instancePath: "C:\\nonexistent-m5",
      fetchFn: makeBridgeFetch({
        statusJson,
        tools,
        onInspect: () => distinctMulti,
      }),
    });
    const svc = new AdvisorService(source);
    const res = await svc.worldInspectBlock({ x: 112, y: 64, z: -18 });
    assert.equal(res.data.itemViews.length, 2);
    assert.equal(res.data.itemViews[1]?.relation, "unverified_distinct");
    assert.notEqual(res.data.itemViews[0]?.items[0]?.componentsKey, res.data.itemViews[1]?.items[0]?.componentsKey);
    assert.equal(res.data.fluidViews.length, 2);
    assert.equal(res.data.fluidViews[1]?.relation, "unverified_distinct");
    assert.equal(res.data.energyViews.length, 2);
    assert.equal(res.data.energyViews[1]?.relation, "unverified_distinct");
    assert.ok(res.data.warnings?.some((w) => w.includes("unverified")));
  });

  it("M5-R3: preserves explicit null contract fields in equipment and block inspect fixtures", () => {
    const eq = readM5Json<PlayerEquipmentSnapshot>("equipment-player-a.json");
    const head = eq.slots.find((s) => s.slot === "head");
    const offhand = eq.slots.find((s) => s.slot === "offhand");
    assert.equal(offhand && Object.hasOwn(offhand, "item"), true);
    assert.equal(offhand?.item, null);
    assert.equal(head?.item?.damageable, true);

    const legs = eq.slots.find((s) => s.slot === "legs");
    assert.equal(legs?.item && Object.hasOwn(legs.item, "remainingDurability"), true);
    assert.equal(legs?.item?.remainingDurability, null);

    const miss = readM5Json<BlockInspectResult>("inspect-no-target.json");
    assert.equal(Object.hasOwn(miss, "machine"), true);
    assert.equal(miss.machine, null);

    const furnace = readM5Json<BlockInspectResult>("inspect-furnace-no-fuel.json");
    assert.equal(furnace.machine && Object.hasOwn(furnace.machine, "output"), true);
    assert.equal(furnace.machine?.output, null);
    assert.equal(furnace.machine && Object.hasOwn(furnace.machine, "burnTimeTotal"), true);
    assert.equal(furnace.machine?.burnTimeTotal, null);
  });

  it("M5-R4: derives mainHand from mc_equipment snapshot first, keeps empty null, falls back only when unreadable", async () => {
    const statusJson = readM4Json<Record<string, unknown>>("bridge-status-normal.json");
    const tools = [
      { name: "mc_status" },
      { name: "mc_knowledge" },
      { name: "mc_inventory" },
      { name: "mc_equipment" },
    ];

    const runWithEquipment = async (invText: string, equipment: PlayerEquipmentSnapshot) => {
      let invCalls = 0;
      const knowledge = readM4Json<Record<string, unknown>>("knowledge-full.json");
      const source = new AimMcpDataSource({
        bridgeMode: "bridge",
        url: "http://127.0.0.1:38122/mcp",
        token: "tok",
        instancePath: "C:\\nonexistent-m5",
        fetchFn: async (_input, init) => {
          const body = JSON.parse(String(init?.body ?? "{}")) as { id?: number; method?: string; params?: { name?: string } };
          if (body.method === "initialize") {
            return new Response(
              JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-06-18", serverInfo: { name: "mineagent-bridge" } } }),
              { status: 200, headers: { "mcp-session-id": "m5r4-sid" } }
            );
          }
          if (body.method === "notifications/initialized") return new Response("", { status: 202 });
          if (body.method === "tools/list") {
            return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { tools } }), { status: 200 });
          }
          const name = body.params?.name;
          if (name === "mc_status") {
            return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: JSON.stringify(statusJson) }] } }), { status: 200 });
          }
          if (name === "mc_knowledge") {
            return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: JSON.stringify(knowledge) }] } }), { status: 200 });
          }
          if (name === "mc_inventory") {
            invCalls += 1;
            return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: invText }] } }), { status: 200 });
          }
          if (name === "mc_equipment") {
            return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: JSON.stringify(equipment) }] } }), { status: 200 });
          }
          return new Response("not found", { status: 404 });
        },
      });
      const svc = new AdvisorService(source);
      const ctx = await svc.worldGetPlayerContext();
      return { ctx, invCalls };
    };

    const baseSlots = readM5Json<PlayerEquipmentSnapshot>("equipment-player-a.json").slots;

    // Sword in stale inventory vs pickaxe in equipment -> both must report pickaxe, zero mc_inventory call.
    const pickaxeEq: PlayerEquipmentSnapshot = {
      available: true,
      selectedHotbarSlot: 0,
      slots: baseSlots.map((s) =>
        s.slot === "mainhand"
          ? {
              ...s,
              status: "occupied",
              item: {
                itemId: "minecraft:diamond_pickaxe",
                count: 1,
                damageable: true,
                damage: 10,
                maxDamage: 1561,
                remainingDurability: 1551,
                enchantments: [],
              },
            }
          : s
      ),
    };
    const r1 = await runWithEquipment("player=PlayerA selected=0\nslot0: minecraft:diamond_sword x1\n", pickaxeEq);
    assert.equal(r1.invCalls, 0);
    assert.equal(r1.ctx.data.mainHand?.itemId, "minecraft:diamond_pickaxe");
    assert.equal(r1.ctx.data.equipment?.slots.find((s) => s.slot === "mainhand")?.item?.itemId, "minecraft:diamond_pickaxe");

    // Pickaxe in stale inventory vs empty mainhand in equipment -> both must report null/empty, zero mc_inventory call.
    const emptyEq: PlayerEquipmentSnapshot = {
      available: true,
      selectedHotbarSlot: 0,
      slots: baseSlots.map((s) =>
        s.slot === "mainhand" ? { slot: "mainhand", hotbarSlot: 0, referencesHotbarSlot: true, status: "empty", item: null } : s
      ),
    };
    const r2 = await runWithEquipment("player=PlayerA selected=0\nslot0: minecraft:diamond_pickaxe x1\n", emptyEq);
    assert.equal(r2.invCalls, 0);
    assert.equal(r2.ctx.data.mainHand, null);
    assert.equal(r2.ctx.data.equipment?.slots.find((s) => s.slot === "mainhand")?.status, "empty");

    // Unreadable mainhand slot in equipment -> falls back to mc_inventory.
    const unreadableEq: PlayerEquipmentSnapshot = {
      available: true,
      selectedHotbarSlot: 0,
      slots: baseSlots.map((s) =>
        s.slot === "mainhand"
          ? { slot: "mainhand", hotbarSlot: 0, referencesHotbarSlot: true, status: "unreadable", item: null, reason: "boom" }
          : s
      ),
    };
    const r3 = await runWithEquipment("player=PlayerA selected=0\nslot0: minecraft:diamond_sword x1\n", unreadableEq);
    assert.equal(r3.invCalls, 1);
    assert.equal(r3.ctx.data.mainHand?.itemId, "minecraft:diamond_sword");
  });

  it("M5-R5: returns sameDimension=false and distance=null across all MockDataSource coordinate branches in another dimension", async () => {
    const mock = new MockDataSource("default");
    const svc = new AdvisorService(mock);

    const targets = [
      { x: 14, y: 64, z: -8 },     // furnace
      { x: 101, y: 64, z: -18 },   // double chest
      { x: 104, y: 64, z: -18 },   // hopper
      { x: 105, y: 64, z: -18 },   // dispenser
      { x: 106, y: 64, z: -18 },   // locked chest
      { x: 999, y: 64, z: 999 },   // unloaded chunk
      { x: 50, y: 70, z: 50 },     // air
    ];

    for (const pos of targets) {
      const other = await svc.worldInspectBlock({ ...pos, dimension: "minecraft:the_nether" });
      assert.equal(other.data.sameDimension, false, `expected sameDimension=false for ${JSON.stringify(pos)}`);
      assert.equal(other.data.distance, null, `expected distance=null for ${JSON.stringify(pos)}`);

      const same = await svc.worldInspectBlock({ ...pos, dimension: "minecraft:overworld" });
      assert.equal(same.data.sameDimension, true, `expected sameDimension=true for ${JSON.stringify(pos)}`);
      assert.equal(typeof same.data.distance, "number", `expected numeric distance for ${JSON.stringify(pos)}`);
    }
  });
});
