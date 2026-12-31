import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { AdvisorService } from "../src/advisor-service.js";
import {
  LOCAL_ARCHIVE_TOOL_NAMES,
  READ_ONLY_TOOL_NAMES,
  type GameDataSource,
} from "../src/contracts.js";
import { AdvisorError, type AdvisorErrorCode } from "../src/errors.js";
import { createMcpServer, resolveMockScenario } from "../src/mcp-server.js";
import { MockDataSource, type MockScenario } from "../src/mock-data-source.js";

async function withMcpClient(
  fn: (ctx: { source: MockDataSource; client: Client }) => Promise<void>,
  scenario: MockScenario = "default"
): Promise<void> {
  const source = new MockDataSource(scenario);
  const service = new AdvisorService(source);
  const server = createMcpServer(service);
  const client = new Client({ name: "mineagent-test-client", version: "0.1.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    await fn({ source, client });
  } finally {
    await Promise.all([client.close(), server.close()]);
  }
}

async function withCustomDataSourceMcpClient(
  dataSource: GameDataSource,
  fn: (client: Client) => Promise<void>
): Promise<void> {
  const server = createMcpServer(new AdvisorService(dataSource));
  const client = new Client({ name: "mineagent-custom-source-client", version: "0.1.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    await fn(client);
  } finally {
    await Promise.all([client.close(), server.close()]);
  }
}

type CallToolReturn = Awaited<ReturnType<Client["callTool"]>>;

function isToolError(result: CallToolReturn): boolean {
  return "isError" in result && result.isError === true;
}

function parseJsonResult(result: CallToolReturn): Record<string, unknown> {
  assert.ok("content" in result && Array.isArray(result.content), "Expected content array in tool result");
  const first = result.content[0];
  assert.ok(first && first.type === "text", "Expected text tool result");
  return JSON.parse(first.text) as Record<string, unknown>;
}

describe("createMcpServer (MCP integration)", () => {
  it("lists strictly the 6 core tools with updated schemas and descriptions", async () => {
    await withMcpClient(async ({ client }) => {
      const { tools } = await client.listTools();
      const names = tools.map((t) => t.name);

      const nameSet = new Set<string>(names);
      assert.deepEqual(names, [...READ_ONLY_TOOL_NAMES, ...LOCAL_ARCHIVE_TOOL_NAMES]);
      assert.equal(nameSet.size, 15);
      assert.equal(nameSet.has("ledger_read"), false);
      assert.equal(nameSet.has("ledger_update"), false);
      assert.equal(nameSet.has("recipe_preference"), false);

      const bomTool = tools.find((t) => t.name === "bom_calculate");
      assert.ok(bomTool);
      assert.ok(bomTool.inputSchema.properties && "dataRevision" in bomTool.inputSchema.properties);
      assert.ok(bomTool.inputSchema.properties && "preferredRecipes" in bomTool.inputSchema.properties);

      const questTool = tools.find((t) => t.name === "quest_plan_path");
      assert.ok(questTool);
      assert.ok(questTool.inputSchema.properties && "targetQuestId" in questTool.inputSchema.properties);
      assert.ok(questTool.inputSchema.properties && "chapter" in questTool.inputSchema.properties);
      assert.ok(questTool.inputSchema.properties && "frontierOnly" in questTool.inputSchema.properties);

      for (const tool of tools) {
        assert.ok(tool.description && tool.description.length > 0);
      }
    });
  });

  it("rejects removed and deferred tools with CAPABILITY_UNAVAILABLE", async () => {
    await withMcpClient(async ({ client }) => {
      for (const forbidden of ["ledger_read", "ledger_update", "recipe_preference"]) {
        const res = await client.callTool({ name: forbidden, arguments: {} });
        assert.equal(isToolError(res), true, `Expected isError=true for ${forbidden}`);
        const payload = parseJsonResult(res);
        const error = payload.error as { code?: string };
        assert.equal(error?.code, "CAPABILITY_UNAVAILABLE", `Expected CAPABILITY_UNAVAILABLE for ${forbidden}`);
      }
    });
  });

  it("returns top-level worldId on all 6 core tools", async () => {
    await withMcpClient(async ({ source, client }) => {
      const expectedWorldId = source.getCurrentWorldId();
      const expectedSessionId = source.getCurrentSessionId();
      const expectedRevision = source.getCurrentDataRevision();

      const calls: Array<{ name: string; arguments: Record<string, unknown> }> = [
        { name: "pack_get_profile", arguments: {} },
        { name: "world_get_player_context", arguments: {} },
        { name: "world_inspect_block", arguments: {} },
        { name: "recipe_lookup", arguments: { itemKey: "铁板", dataRevision: expectedRevision } },
        { name: "storage_get_inventory", arguments: {} },
        { name: "storage_network_list", arguments: {} },
        { name: "storage_network_patterns", arguments: {} },
        { name: "storage_network_jobs", arguments: {} },
        { name: "bom_calculate", arguments: { targetItemId: "pack:iron_plate", quantity: 10 } },
        { name: "quest_plan_path", arguments: {} },
        { name: "playlog_list", arguments: {} },
      ];

      for (const req of calls) {
        const res = await client.callTool(req);
        assert.equal(isToolError(res), false, `Expected success for ${req.name}`);
        const payload = parseJsonResult(res);
        assert.equal(payload.worldId, expectedWorldId, `Missing/wrong worldId on ${req.name}`);
        assert.equal(payload.sessionId, expectedSessionId);
        assert.equal(payload.dataRevision, expectedRevision);
      }
    });
  });

  it("supports bom_calculate preferredRecipes and dataRevision binding and enforces strict INVALID_ARGUMENT", async () => {
    await withMcpClient(async ({ source, client }) => {
      const currentRevision = source.getCurrentDataRevision();

      const okRes = await client.callTool({
        name: "bom_calculate",
        arguments: {
          targetItemId: "pack:iron_gear",
          quantity: 2,
          dataRevision: currentRevision,
          preferredRecipes: { "pack:iron_gear": "pack:iron_gear_press" },
        },
      });
      assert.equal(isToolError(okRes), false);
      const okPayload = parseJsonResult(okRes);
      const bomData = okPayload.data as {
        bom: {
          steps: Array<{ recipeId: string; batches: number }>;
          recipeSelections: Array<{
            itemKey: string;
            adoptedRecipeId: string | null;
            usedPreferred?: boolean;
          }>;
        };
      };
      assert.equal(bomData.bom.steps[0]?.recipeId, "pack:iron_gear_press");
      assert.equal(bomData.bom.steps[0]?.batches, 1);
      const gearSel = bomData.bom.recipeSelections.find((s) => s.itemKey === "pack:iron_gear");
      assert.equal(gearSel?.adoptedRecipeId, "pack:iron_gear_press");
      assert.equal(gearSel?.usedPreferred, true);

      // Invalid arguments must fail with INVALID_ARGUMENT instead of coercing defaults.
      const invalidCases: Array<{ label: string; args: Record<string, unknown> }> = [
        { label: "missing targetItemId", args: { quantity: 1 } },
        { label: "empty targetItemId", args: { targetItemId: "", quantity: 1 } },
        { label: "whitespace targetItemId", args: { targetItemId: "   ", quantity: 1 } },
        { label: "missing quantity", args: { targetItemId: "pack:iron_plate" } },
        { label: "negative quantity", args: { targetItemId: "pack:iron_plate", quantity: -1 } },
        { label: "non-number quantity", args: { targetItemId: "pack:iron_plate", quantity: "4" } },
        {
          label: "array preferredRecipes",
          args: { targetItemId: "pack:iron_plate", quantity: 1, preferredRecipes: ["r1"] },
        },
        {
          label: "empty key in preferredRecipes",
          args: { targetItemId: "pack:iron_plate", quantity: 1, preferredRecipes: { "": "r1" } },
        },
        {
          label: "whitespace key in preferredRecipes",
          args: { targetItemId: "pack:iron_plate", quantity: 1, preferredRecipes: { "  ": "r1" } },
        },
        {
          label: "empty value in preferredRecipes",
          args: { targetItemId: "pack:iron_plate", quantity: 1, preferredRecipes: { "pack:iron_plate": "" } },
        },
        {
          label: "non-string value in preferredRecipes",
          args: { targetItemId: "pack:iron_plate", quantity: 1, preferredRecipes: { "pack:iron_plate": 42 } },
        },
        {
          label: "non-integer dataRevision",
          args: { targetItemId: "pack:iron_plate", quantity: 1, dataRevision: 1.5 },
        },
        {
          label: "non-boolean useVisibleInventory",
          args: { targetItemId: "pack:iron_plate", quantity: 1, useVisibleInventory: "true" },
        },
        {
          label: "non-string item in stopAtItems",
          args: { targetItemId: "pack:iron_plate", quantity: 1, stopAtItems: [123] },
        },
      ];

      for (const tc of invalidCases) {
        const res = await client.callTool({ name: "bom_calculate", arguments: tc.args });
        assert.equal(isToolError(res), true, `Expected isError=true for ${tc.label}`);
        const errPayload = parseJsonResult(res);
        assert.equal(
          (errPayload.error as { code?: string })?.code,
          "INVALID_ARGUMENT",
          `Expected INVALID_ARGUMENT for ${tc.label}`
        );
      }

      // Stale dataRevision -> SESSION_EXPIRED
      source.bumpDataRevision();
      const staleRes = await client.callTool({
        name: "bom_calculate",
        arguments: {
          targetItemId: "pack:iron_plate",
          quantity: 4,
          dataRevision: currentRevision,
        },
      });
      assert.equal(isToolError(staleRes), true);
      assert.equal((parseJsonResult(staleRes).error as { code?: string })?.code, "SESSION_EXPIRED");
    });
  });

  it("supports quest_plan_path unfiltered and filtered calls over MCP", async () => {
    await withMcpClient(async ({ client }) => {
      const unfiltered = await client.callTool({ name: "quest_plan_path", arguments: {} });
      assert.equal(isToolError(unfiltered), false);
      const unfilteredData = parseJsonResult(unfiltered).data as {
        totalNodeCount: number;
        nodes: Array<{ id: string }>;
        appliedFilters: Record<string, unknown>;
      };
      assert.equal(unfilteredData.totalNodeCount, 5);
      assert.equal(unfilteredData.nodes.length, 5);
      assert.deepEqual(unfilteredData.appliedFilters, {});

      const frontier = await client.callTool({
        name: "quest_plan_path",
        arguments: { frontierOnly: true },
      });
      assert.equal(isToolError(frontier), false);
      const frontierData = parseJsonResult(frontier).data as { nodes: Array<{ id: string }> };
      assert.deepEqual(
        frontierData.nodes.map((n) => n.id),
        ["7382910485719283746", "7382910485719283749"]
      );

      const chapter = await client.callTool({
        name: "quest_plan_path",
        arguments: { chapter: "工业起步" },
      });
      assert.equal(isToolError(chapter), false);
      const chapterData = parseJsonResult(chapter).data as { nodes: Array<{ id: string }> };
      assert.deepEqual(
        chapterData.nodes.map((n) => n.id),
        ["7382910485719283745", "7382910485719283746", "7382910485719283747"]
      );

      const targetOnly = await client.callTool({
        name: "quest_plan_path",
        arguments: { targetQuestId: "7382910485719283748" },
      });
      assert.equal(isToolError(targetOnly), false);
      const targetOnlyData = parseJsonResult(targetOnly).data as { nodes: Array<{ id: string }> };
      assert.deepEqual(
        targetOnlyData.nodes.map((n) => n.id),
        [
          "7382910485719283745",
          "7382910485719283746",
          "7382910485719283747",
          "7382910485719283748",
        ]
      );

      const targetCombined = await client.callTool({
        name: "quest_plan_path",
        arguments: { targetQuestId: "7382910485719283748", frontierOnly: true },
      });
      assert.equal(isToolError(targetCombined), false);
      const targetCombinedData = parseJsonResult(targetCombined).data as { nodes: Array<{ id: string }> };
      assert.deepEqual(
        targetCombinedData.nodes.map((n) => n.id),
        ["7382910485719283746"]
      );

      const unknownTarget = await client.callTool({
        name: "quest_plan_path",
        arguments: { targetQuestId: "9999999999999999999" },
      });
      assert.equal(isToolError(unknownTarget), true);
      assert.equal((parseJsonResult(unknownTarget).error as { code?: string })?.code, "NOT_FOUND");

      const invalidFilter = await client.callTool({
        name: "quest_plan_path",
        arguments: { frontierOnly: "yes" },
      });
      assert.equal(isToolError(invalidFilter), true);
      assert.equal((parseJsonResult(invalidFilter).error as { code?: string })?.code, "INVALID_ARGUMENT");
    });
  });

  it("rejects stale and empty sessionId after restartWorld over MCP", async () => {
    await withMcpClient(async ({ source, client }) => {
      const before = parseJsonResult(await client.callTool({ name: "pack_get_profile", arguments: {} }));
      const newSessionId = source.restartWorld();
      const after = parseJsonResult(await client.callTool({ name: "pack_get_profile", arguments: {} }));

      assert.equal(after.worldId, before.worldId);
      assert.equal(after.sessionId, newSessionId);
      assert.notEqual(after.sessionId, before.sessionId);

      const staleRes = await client.callTool({
        name: "world_get_player_context",
        arguments: { sessionId: before.sessionId },
      });
      assert.equal(isToolError(staleRes), true);
      assert.equal((parseJsonResult(staleRes).error as { code?: string })?.code, "SESSION_EXPIRED");

      const emptyRes = await client.callTool({
        name: "world_get_player_context",
        arguments: { sessionId: "" },
      });
      assert.equal(isToolError(emptyRes), true);
      assert.equal((parseJsonResult(emptyRes).error as { code?: string })?.code, "SESSION_EXPIRED");
    });
  });

  it("rotates sessionId across real stdio MCP server restarts and rejects the old sessionId", async () => {
    const serverEntry = fileURLToPath(new URL("../src/mcp-server.js", import.meta.url));

    const runStdioSession = async <T>(fn: (client: Client) => Promise<T>): Promise<T> => {
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [serverEntry],
        stderr: "pipe",
      });
      const client = new Client({ name: "mineagent-stdio-test-client", version: "0.1.0" });
      await client.connect(transport);
      try {
        return await fn(client);
      } finally {
        await client.close();
      }
    };

    const firstProfile = await runStdioSession(async (client) => {
      const res = await client.callTool({ name: "pack_get_profile", arguments: {} });
      assert.equal(isToolError(res), false);
      return parseJsonResult(res);
    });

    await runStdioSession(async (client) => {
      const secondRes = await client.callTool({ name: "pack_get_profile", arguments: {} });
      assert.equal(isToolError(secondRes), false);
      const secondProfile = parseJsonResult(secondRes);

      assert.equal(secondProfile.worldId, firstProfile.worldId);
      assert.notEqual(secondProfile.sessionId, firstProfile.sessionId);

      const staleRes = await client.callTool({
        name: "world_get_player_context",
        arguments: { sessionId: firstProfile.sessionId },
      });
      assert.equal(isToolError(staleRes), true);
      assert.equal((parseJsonResult(staleRes).error as { code?: string })?.code, "SESSION_EXPIRED");
    });
  });

  it("rejects in-flight save switch over MCP with SESSION_EXPIRED", async () => {
    const base = new MockDataSource("default");
    let triggered = false;
    const wrapped: GameDataSource = {
      kind: base.kind,
      getProfile: (sessionId) => base.getProfile(sessionId),
      async getPlayerContext(sessionId) {
        const res = await base.getPlayerContext(sessionId);
        if (!triggered) {
          triggered = true;
          base.switchScenario("same-name-alt-save");
        }
        return res;
      },
      queryRecipes: (input) => base.queryRecipes(input),
      getInventory: (scope, sessionId) => base.getInventory(scope, sessionId),
      getQuestProgress: (sessionId) => base.getQuestProgress(sessionId),
    };

    const server = createMcpServer(new AdvisorService(wrapped));
    const client = new Client({ name: "mineagent-inflight-test-client", version: "0.1.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const res = await client.callTool({ name: "world_get_player_context", arguments: {} });
      assert.equal(isToolError(res), true);
      assert.equal((parseJsonResult(res).error as { code?: string })?.code, "SESSION_EXPIRED");
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });

  it("verifies tool/parameter descriptions, compatible inputSchemas, and error code coverage", async () => {
    await withMcpClient(async ({ client }) => {
      const { tools } = await client.listTools();
      assert.deepEqual(
        tools.map((t) => t.name),
        [...READ_ONLY_TOOL_NAMES, ...LOCAL_ARCHIVE_TOOL_NAMES]
      );

      const expectedSchema: Record<
        string,
        { required?: string[]; properties: Record<string, string> }
      > = {
        pack_get_profile: { properties: { sessionId: "string" } },
        world_get_player_context: { properties: { sessionId: "string" } },
        world_inspect_block: {
          properties: {
            sessionId: "string",
            x: "number",
            y: "number",
            z: "number",
            dimension: "string",
            expectedBlockId: "string",
          },
        },
        recipe_lookup: {
          properties: {
            sessionId: "string",
            dataRevision: "number",
            itemKey: "string",
            cursor: "string",
            limit: "number",
          },
        },
        storage_get_inventory: {
          properties: {
            scope: "string",
            sessionId: "string",
            itemId: "string",
            componentsKey: "string",
            radiusXZ: "number",
            radiusY: "number",
            regionIds: "array",
            cursor: "string",
            page: "number",
            limit: "number",
            includePlayer: "boolean",
            networkIds: "array",
            includeNetworks: "boolean",
            query: "string",
          },
        },
        storage_network_list: {
          properties: {
            sessionId: "string",
            action: "string",
            regionIds: "array",
            x: "number",
            y: "number",
            z: "number",
            dimension: "string",
            radiusXZ: "number",
            networkId: "string",
            name: "string",
            expectedRevision: "number",
          },
        },
        storage_network_patterns: {
          properties: {
            sessionId: "string",
            dataRevision: "number",
            action: "string",
            networkId: "string",
            networkIds: "array",
            outputItemId: "string",
            inputItemId: "string",
            patternKind: "string",
            page: "number",
            limit: "number",
            targetItemId: "string",
            targetComponentsKey: "string",
            quantity: "number",
            verifyExistingChain: "boolean",
            preferredRecipes: "object",
            stopAtItems: "array",
          },
        },
        storage_network_jobs: {
          properties: {
            sessionId: "string",
            networkId: "string",
            networkIds: "array",
            radiusXZ: "number",
            x: "number",
            y: "number",
            z: "number",
            dimension: "string",
          },
        },
        bom_calculate: {
          required: ["targetItemId", "quantity"],
          properties: {
            targetItemId: "string",
            targetComponentsKey: "string",
            quantity: "number",
            sessionId: "string",
            dataRevision: "number",
            useVisibleInventory: "boolean",
            inventoryScope: "string",
            regionIds: "array",
            includePlayer: "boolean",
            networkIds: "array",
            includeNetworks: "boolean",
            respectNetworkPatterns: "boolean",
            preferredRecipes: "object",
            stopAtItems: "array",
            maxSteps: "number",
          },
        },
        quest_plan_path: {
          properties: {
            sessionId: "string",
            targetQuestId: "string",
            chapter: "string",
            frontierOnly: "boolean",
            privateOnly: "boolean",
          },
        },
        region_list: {
          properties: {
            sessionId: "string",
            kind: "string",
            name: "string",
            type: "string",
            dimension: "string",
          },
        },
        region_inspect: {
          required: ["regionIds"],
          properties: {
            sessionId: "string",
            regionIds: "array",
            deviceFilter: "object",
            page: "number",
            limit: "number",
            cursor: "string",
          },
        },
        region_edit: {
          required: ["expectedRevision", "target", "action"],
          properties: {
            sessionId: "string",
            expectedRevision: "number",
            target: "string",
            action: "string",
            id: "string",
            name: "string",
            type: "string",
            dimension: "string",
            shape: "string",
            cornerA: "object",
            cornerB: "object",
            vertices: "array",
            minY: "number",
            maxY: "number",
            color: "string",
            notes: "string",
            source: "object",
            position: "object",
            fromPlayerPosition: "boolean",
            fromCrosshair: "boolean",
            sourceWorldId: "string",
            confirmFingerprintChange: "boolean",
            confirmReset: "boolean",
          },
        },
        playlog_list: {
          properties: {
            sessionId: "string",
            worldId: "string",
            status: "string",
            query: "string",
            limit: "number",
            order: "string",
          },
        },
        playlog_edit: {
          required: ["action"],
          properties: {
            sessionId: "string",
            worldId: "string",
            action: "string",
            targetSessionId: "string",
            mode: "string",
            expectedRevision: "number",
            summary: "string",
            completedItems: "array",
            issuesResolved: "array",
            openIssues: "array",
            nextSteps: "array",
            questProgress: "object",
            overwriteExisting: "boolean",
            reason: "string",
          },
        },
      };

      const expectedErrorKeywords: Record<string, AdvisorErrorCode[]> = {
        pack_get_profile: ["NOT_SINGLEPLAYER", "SESSION_EXPIRED", "INVALID_ARGUMENT", "BRIDGE_OFFLINE", "TIMEOUT"],
        world_get_player_context: [
          "NOT_SINGLEPLAYER",
          "SESSION_EXPIRED",
          "CAPABILITY_UNAVAILABLE",
          "INVALID_ARGUMENT",
          "BRIDGE_OFFLINE",
          "TIMEOUT",
        ],
        world_inspect_block: [
          "NOT_SINGLEPLAYER",
          "SESSION_EXPIRED",
          "CAPABILITY_UNAVAILABLE",
          "INVALID_ARGUMENT",
          "BRIDGE_OFFLINE",
          "TIMEOUT",
        ],
        recipe_lookup: [
          "SESSION_EXPIRED",
          "NOT_SINGLEPLAYER",
          "CAPABILITY_UNAVAILABLE",
          "INVALID_ARGUMENT",
          "BRIDGE_OFFLINE",
          "TIMEOUT",
        ],
        storage_get_inventory: [
          "NOT_SINGLEPLAYER",
          "SESSION_EXPIRED",
          "CAPABILITY_UNAVAILABLE",
          "INVALID_ARGUMENT",
          "BRIDGE_OFFLINE",
          "TIMEOUT",
        ],
        storage_network_list: [
          "NOT_SINGLEPLAYER",
          "SESSION_EXPIRED",
          "CAPABILITY_UNAVAILABLE",
          "NOT_FOUND",
          "CONFLICT",
          "INVALID_ARGUMENT",
          "BRIDGE_OFFLINE",
          "TIMEOUT",
        ],
        storage_network_patterns: [
          "NOT_SINGLEPLAYER",
          "SESSION_EXPIRED",
          "CAPABILITY_UNAVAILABLE",
          "INVALID_ARGUMENT",
          "BRIDGE_OFFLINE",
          "TIMEOUT",
        ],
        storage_network_jobs: [
          "NOT_SINGLEPLAYER",
          "SESSION_EXPIRED",
          "CAPABILITY_UNAVAILABLE",
          "INVALID_ARGUMENT",
          "BRIDGE_OFFLINE",
          "TIMEOUT",
        ],
        bom_calculate: [
          "INVALID_ARGUMENT",
          "SESSION_EXPIRED",
          "NOT_SINGLEPLAYER",
          "CAPABILITY_UNAVAILABLE",
          "BRIDGE_OFFLINE",
          "TIMEOUT",
        ],
        quest_plan_path: [
          "NOT_FOUND",
          "CAPABILITY_UNAVAILABLE",
          "INVALID_ARGUMENT",
          "NOT_SINGLEPLAYER",
          "SESSION_EXPIRED",
          "BRIDGE_OFFLINE",
          "TIMEOUT",
        ],
        region_list: [
          "CORRUPT_DATA",
          "INVALID_ARGUMENT",
          "NOT_SINGLEPLAYER",
          "SESSION_EXPIRED",
          "BRIDGE_OFFLINE",
          "TIMEOUT",
        ],
        region_inspect: [
          "CAPABILITY_UNAVAILABLE",
          "NOT_FOUND",
          "CONFLICT",
          "CORRUPT_DATA",
          "INVALID_ARGUMENT",
          "NOT_SINGLEPLAYER",
          "SESSION_EXPIRED",
          "BRIDGE_OFFLINE",
          "TIMEOUT",
        ],
        region_edit: [
          "CONFLICT",
          "CORRUPT_DATA",
          "NOT_FOUND",
          "INVALID_ARGUMENT",
          "NOT_SINGLEPLAYER",
          "SESSION_EXPIRED",
          "BRIDGE_OFFLINE",
          "TIMEOUT",
        ],
        playlog_list: [
          "CORRUPT_DATA",
          "NOT_FOUND",
          "CONFLICT",
          "INVALID_ARGUMENT",
          "NOT_SINGLEPLAYER",
          "SESSION_EXPIRED",
          "BRIDGE_OFFLINE",
          "TIMEOUT",
        ],
        playlog_edit: [
          "CONFLICT",
          "CORRUPT_DATA",
          "NOT_FOUND",
          "INVALID_ARGUMENT",
          "NOT_SINGLEPLAYER",
          "SESSION_EXPIRED",
          "BRIDGE_OFFLINE",
          "TIMEOUT",
        ],
      };

      for (const tool of tools) {
        const spec = expectedSchema[tool.name];
        assert.ok(spec, `Unexpected tool ${tool.name}`);
        assert.equal(tool.inputSchema.type, "object");
        assert.deepEqual(tool.inputSchema.required ?? undefined, spec.required);

        const desc = tool.description ?? "";
        assert.ok(desc.trim().length > 0, `Tool ${tool.name} description must be non-empty`);
        for (const identityField of ["worldId", "sessionId", "dataRevision"]) {
          assert.ok(desc.includes(identityField), `Tool ${tool.name} description must mention ${identityField}`);
        }
        for (const errCode of expectedErrorKeywords[tool.name] ?? []) {
          assert.ok(desc.includes(errCode), `Tool ${tool.name} description must mention ${errCode}`);
        }

        const props = (tool.inputSchema.properties ?? {}) as Record<
          string,
          { type?: string; description?: string }
        >;
        assert.deepEqual(Object.keys(props).sort(), Object.keys(spec.properties).sort());
        for (const [propName, expectedType] of Object.entries(spec.properties)) {
          const propDef = props[propName];
          assert.ok(propDef, `Missing property ${tool.name}.${propName}`);
          assert.equal(propDef.type, expectedType, `Type mismatch on ${tool.name}.${propName}`);
          assert.ok(
            typeof propDef.description === "string" && propDef.description.trim().length > 0,
            `Property ${tool.name}.${propName} must have a non-empty description`
          );
        }
      }

      const byName = new Map(tools.map((t) => [t.name, t]));
      assert.ok(byName.get("recipe_lookup")?.description?.includes("incomplete"));
      assert.ok(
        (byName.get("recipe_lookup")?.inputSchema.properties?.limit as { description?: string })?.description?.includes(
          "1..200"
        )
      );
      assert.ok(byName.get("storage_get_inventory")?.description?.includes("omittedScopes"));
      assert.ok(byName.get("bom_calculate")?.description?.includes("netDeficit"));
      assert.ok(byName.get("bom_calculate")?.description?.includes("recipeSelections"));
      assert.ok(
        (
          byName.get("bom_calculate")?.inputSchema.properties?.preferredRecipes as { description?: string }
        )?.description?.includes("makeItemKey")
      );
      assert.ok(
        (
          byName.get("bom_calculate")?.inputSchema.properties?.maxSteps as { description?: string }
        )?.description?.includes("200")
      );
      assert.ok(byName.get("quest_plan_path")?.description?.includes("dependencyMode"));
      assert.ok(
        (
          byName.get("quest_plan_path")?.inputSchema.properties?.targetQuestId as { description?: string }
        )?.description?.includes("string")
      );
    });
  });

  it("resolveMockScenario handles defaults, all valid scenarios, and invalid values", () => {
    assert.equal(resolveMockScenario(undefined), "default");
    assert.equal(resolveMockScenario(""), "default");
    assert.equal(resolveMockScenario("   \t\n "), "default");

    const valid: MockScenario[] = ["default", "same-name-alt", "same-name-alt-save", "no-quests", "lan-open"];
    for (const scenario of valid) {
      assert.equal(resolveMockScenario(scenario), scenario);
      assert.equal(resolveMockScenario(`  ${scenario}  `), scenario);
    }

    for (const invalid of ["unknown", "DEFAULT", "same_name_alt", "null"]) {
      assert.throws(
        () => resolveMockScenario(invalid),
        (err: unknown) => err instanceof AdvisorError && err.code === "INVALID_ARGUMENT"
      );
    }
  });

  it("supports MINEAGENT_MOCK_SCENARIO over real stdio subprocess and fails fast on invalid values", async () => {
    const serverEntry = fileURLToPath(new URL("../src/mcp-server.js", import.meta.url));
    const baseEnv: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v !== undefined && k !== "MINEAGENT_MOCK_SCENARIO") {
        baseEnv[k] = v;
      }
    }

    const runScenarioStdio = async (scenario: string): Promise<{ profile: Record<string, unknown>; quests: Record<string, unknown> }> => {
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [serverEntry],
        env: { ...baseEnv, MINEAGENT_MOCK_SCENARIO: scenario },
        stderr: "pipe",
      });
      const client = new Client({ name: `mineagent-scenario-${scenario}`, version: "0.1.0" });
      await client.connect(transport);
      try {
        const profileRes = await client.callTool({ name: "pack_get_profile", arguments: {} });
        assert.equal(isToolError(profileRes), false);
        const questRes = await client.callTool({ name: "quest_plan_path", arguments: {} });
        assert.equal(isToolError(questRes), false);
        return {
          profile: parseJsonResult(profileRes),
          quests: parseJsonResult(questRes),
        };
      } finally {
        await client.close();
      }
    };

    const defaultRun = await runScenarioStdio("default");
    const altRun = await runScenarioStdio("same-name-alt");

    const defaultWorld = (defaultRun.profile.data as { world: { displayName: string } }).world;
    const altWorld = (altRun.profile.data as { world: { displayName: string } }).world;
    assert.equal(defaultWorld.displayName, "My Tech World");
    assert.equal(altWorld.displayName, "My Tech World");
    assert.notEqual(defaultRun.profile.worldId, altRun.profile.worldId);

    assert.equal((defaultRun.quests.data as { nodes: unknown[] }).nodes.length, 5);
    assert.equal((altRun.quests.data as { nodes: unknown[] }).nodes.length, 0);

    // Invalid MINEAGENT_MOCK_SCENARIO must exit non-zero before serving, not fall back to "default".
    const badProc = spawnSync(process.execPath, [serverEntry], {
      env: { ...baseEnv, MINEAGENT_MOCK_SCENARIO: "invalid-scenario" },
      input: "",
      encoding: "utf8",
      timeout: 5000,
    });
    assert.notEqual(badProc.status, 0);
    assert.match(badProc.stderr, /MINEAGENT_MOCK_SCENARIO/);
  });

  it("propagates NOT_SINGLEPLAYER, CAPABILITY_UNAVAILABLE, BRIDGE_OFFLINE, TIMEOUT, and same-name-alt switch over MCP", async () => {
    // 1. lan-open -> NOT_SINGLEPLAYER
    await withMcpClient(async ({ client }) => {
      for (const toolName of ["pack_get_profile", "world_get_player_context", "storage_get_inventory"]) {
        const res = await client.callTool({ name: toolName, arguments: {} });
        assert.equal(isToolError(res), true);
        assert.equal((parseJsonResult(res).error as { code?: string })?.code, "NOT_SINGLEPLAYER");
      }
    }, "lan-open");

    // 2. no-quests -> CAPABILITY_UNAVAILABLE on quest_plan_path
    await withMcpClient(async ({ client }) => {
      const res = await client.callTool({ name: "quest_plan_path", arguments: {} });
      assert.equal(isToolError(res), true);
      assert.equal((parseJsonResult(res).error as { code?: string })?.code, "CAPABILITY_UNAVAILABLE");
    }, "no-quests");

    // 3. BRIDGE_OFFLINE and TIMEOUT via custom GameDataSource
    for (const injectedCode of ["BRIDGE_OFFLINE", "TIMEOUT"] as const) {
      const base = new MockDataSource("default");
      const failingSource: GameDataSource = {
        kind: "native_bridge",
        getProfile: (sessionId) => base.getProfile(sessionId),
        getPlayerContext: async () => {
          throw new AdvisorError(injectedCode, `Simulated ${injectedCode}`);
        },
        queryRecipes: (input) => base.queryRecipes(input),
        getInventory: (scope, sessionId) => base.getInventory(scope, sessionId),
        getQuestProgress: async () => {
          throw new AdvisorError(injectedCode, `Simulated ${injectedCode}`);
        },
      };

      await withCustomDataSourceMcpClient(failingSource, async (client) => {
        for (const toolName of ["world_get_player_context", "quest_plan_path"]) {
          const res = await client.callTool({ name: toolName, arguments: {} });
          assert.equal(isToolError(res), true, `Expected isError=true for ${injectedCode} on ${toolName}`);
          assert.equal((parseJsonResult(res).error as { code?: string })?.code, injectedCode);
        }
      });
    }

    // 4. In-flight switch to same-name-alt -> SESSION_EXPIRED over MCP
    const base = new MockDataSource("default");
    let switched = false;
    const altSwitchSource: GameDataSource = {
      kind: base.kind,
      getProfile: (sessionId) => base.getProfile(sessionId),
      getPlayerContext: (sessionId) => base.getPlayerContext(sessionId),
      queryRecipes: (input) => base.queryRecipes(input),
      async getInventory(scope, sessionId) {
        const res = await base.getInventory(scope, sessionId);
        if (!switched) {
          switched = true;
          base.switchScenario("same-name-alt");
        }
        return res;
      },
      getQuestProgress: (sessionId) => base.getQuestProgress(sessionId),
    };

    await withCustomDataSourceMcpClient(altSwitchSource, async (client) => {
      const res = await client.callTool({
        name: "bom_calculate",
        arguments: { targetItemId: "pack:iron_plate", quantity: 4 },
      });
      assert.equal(isToolError(res), true);
      assert.equal((parseJsonResult(res).error as { code?: string })?.code, "SESSION_EXPIRED");
    });
  });

  it("handles post-reload recipe removal over MCP (stale revision -> SESSION_EXPIRED, refreshed -> recipe_not_found fallback)", async () => {
    const base = new MockDataSource("default");
    let removePressRecipe = false;
    const reloadSource: GameDataSource = {
      kind: base.kind,
      getProfile: (sessionId) => base.getProfile(sessionId),
      getPlayerContext: (sessionId) => base.getPlayerContext(sessionId),
      async queryRecipes(input) {
        const res = await base.queryRecipes(input);
        if (!removePressRecipe) {
          return res;
        }
        return {
          ...res,
          data: {
            ...res.data,
            items: res.data.items.filter((r) => r.recipeId !== "pack:iron_gear_press"),
          },
        };
      },
      getInventory: (scope, sessionId) => base.getInventory(scope, sessionId),
      getQuestProgress: (sessionId) => base.getQuestProgress(sessionId),
    };

    await withCustomDataSourceMcpClient(reloadSource, async (client) => {
      const initialProfile = parseJsonResult(await client.callTool({ name: "pack_get_profile", arguments: {} }));
      const initialRev = initialProfile.dataRevision as number;

      // Simulate /reload bumping revision and removing pack:iron_gear_press.
      removePressRecipe = true;
      const newRev = base.bumpDataRevision();

      const staleRes = await client.callTool({
        name: "bom_calculate",
        arguments: {
          targetItemId: "pack:iron_gear",
          quantity: 2,
          dataRevision: initialRev,
          preferredRecipes: { "pack:iron_gear": "pack:iron_gear_press" },
        },
      });
      assert.equal(isToolError(staleRes), true);
      const staleErr = parseJsonResult(staleRes).error as {
        code?: string;
        details?: { currentDataRevision?: number };
      };
      assert.equal(staleErr.code, "SESSION_EXPIRED");
      assert.equal(staleErr.details?.currentDataRevision, newRev);

      const refreshedProfile = parseJsonResult(await client.callTool({ name: "pack_get_profile", arguments: {} }));
      assert.equal(refreshedProfile.dataRevision, newRev);

      const fallbackRes = await client.callTool({
        name: "bom_calculate",
        arguments: {
          targetItemId: "pack:iron_gear",
          quantity: 2,
          dataRevision: refreshedProfile.dataRevision,
          preferredRecipes: { "pack:iron_gear": "pack:iron_gear_press" },
        },
      });
      assert.equal(isToolError(fallbackRes), false);
      const fallbackData = parseJsonResult(fallbackRes).data as {
        bom: {
          steps: Array<{ recipeId: string; batches: number }>;
          recipeSelections: Array<{
            itemKey: string;
            preferredRecipeId?: string;
            adoptedRecipeId: string | null;
            usedPreferred?: boolean;
            fallbackReason?: string;
          }>;
        };
      };
      const gearSel = fallbackData.bom.recipeSelections.find((s) => s.itemKey === "pack:iron_gear");
      assert.equal(gearSel?.preferredRecipeId, "pack:iron_gear_press");
      assert.equal(gearSel?.usedPreferred, false);
      assert.equal(gearSel?.fallbackReason, "recipe_not_found");
      assert.equal(gearSel?.adoptedRecipeId, "pack:iron_gear_basic");
      assert.equal(fallbackData.bom.steps[0]?.recipeId, "pack:iron_gear_basic");
    });
  });

  it("exposes ui_jei_bookmark only when enableClientUiTools is true and validates arguments", async () => {
    const base = new MockDataSource("default");
    const uiSource: GameDataSource = {
      kind: "aim_mcp",
      getProfile: (sessionId) => base.getProfile(sessionId),
      getPlayerContext: (sessionId) => base.getPlayerContext(sessionId),
      queryRecipes: (input) => base.queryRecipes(input),
      getInventory: (scope, sessionId) => base.getInventory(scope, sessionId),
      getQuestProgress: (sessionId) => base.getQuestProgress(sessionId),
      async pushJeiBookmark(input) {
        const profile = await base.getProfile(input.sessionId);
        return {
          worldId: profile.worldId,
          sessionId: profile.sessionId,
          dataRevision: profile.dataRevision,
          source: "aim_mcp",
          sampledAt: profile.sampledAt,
          data: {
            ok: true,
            action: input.action,
            applied: true,
            alreadyPresent: false,
            targetKind: input.recipeId ? "recipe" : "item",
            resolvedId: input.recipeId ?? input.itemId ?? "unknown",
            fallbackToItem: false,
          },
        };
      },
    };

    // Default mode rejects ui_jei_bookmark and exposes only read-only + local archive tools.
    await withCustomDataSourceMcpClient(uiSource, async (client) => {
      const { tools } = await client.listTools();
      assert.deepEqual(
        tools.map((t) => t.name),
        [...READ_ONLY_TOOL_NAMES, ...LOCAL_ARCHIVE_TOOL_NAMES]
      );
      const denied = await client.callTool({
        name: "ui_jei_bookmark",
        arguments: { action: "add", itemId: "minecraft:iron_ingot" },
      });
      assert.equal(isToolError(denied), true);
      assert.equal((parseJsonResult(denied).error as { code?: string })?.code, "CAPABILITY_UNAVAILABLE");
    });

    // Opt-in UI mode exposes ui_jei_bookmark and validates inputs.
    const service = new AdvisorService(uiSource, undefined, { enableClientUiTools: true });
    const server = createMcpServer(service, { enableClientUiTools: true });
    const client = new Client({ name: "mineagent-ui-test-client", version: "0.2.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const { tools } = await client.listTools();
      assert.equal(tools.length, 18);
      assert.equal(tools.some((t) => t.name === "ui_jei_bookmark"), true);
      assert.equal(tools.some((t) => t.name === "ui_map_overlay"), true);
      assert.equal(tools.some((t) => t.name === "region_inspect"), true);

      const missingTarget = await client.callTool({
        name: "ui_jei_bookmark",
        arguments: { action: "add" },
      });
      assert.equal(isToolError(missingTarget), true);
      assert.equal((parseJsonResult(missingTarget).error as { code?: string })?.code, "INVALID_ARGUMENT");

      const okRes = await client.callTool({
        name: "ui_jei_bookmark",
        arguments: { action: "add", recipeId: "allthemods:universal_press" },
      });
      assert.equal(isToolError(okRes), false);
      const data = parseJsonResult(okRes).data as { resolvedId?: string; targetKind?: string };
      assert.equal(data.resolvedId, "allthemods:universal_press");
      assert.equal(data.targetKind, "recipe");
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });

  it("supports region_inspect over MCP and validates arguments strictly", async () => {
    const workspaceDir = mkdtempSync(join(tmpdir(), "mineagent-mcp-m8-"));
    const source = new MockDataSource("default");
    const service = new AdvisorService(source, undefined, { workspaceDir, enableClientUiTools: true });
    const server = createMcpServer(service, { enableClientUiTools: true });
    const client = new Client({ name: "mineagent-m8-mcp-client", version: "0.4.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const created = await client.callTool({
        name: "region_edit",
        arguments: {
          expectedRevision: 0,
          target: "region",
          action: "create",
          id: "w-1f",
          name: "仓储区",
          type: "storage",
          dimension: "minecraft:overworld",
          shape: "cuboid",
          cornerA: { x: 96, y: 56, z: -24 },
          cornerB: { x: 112, y: 65, z: -8 },
        },
      });
      assert.equal(isToolError(created), false);

      const inspected = await client.callTool({
        name: "region_inspect",
        arguments: { regionIds: ["w-1f"], page: 0, limit: 10 },
      });
      assert.equal(isToolError(inspected), false);
      const inspectPayload = parseJsonResult(inspected);
      assert.equal(inspectPayload.worldId, source.getCurrentWorldId());
      const inspectData = inspectPayload.data as {
        regionsRevision: number;
        deviceSummary: Array<{ kind: string; count: number }>;
        devices: Array<{ sourceId: string }>;
        ordinaryBlocksNote: string;
      };
      assert.equal(inspectData.regionsRevision, 1);
      assert.ok(inspectData.devices.length >= 3);
      assert.ok(inspectData.deviceSummary.length >= 3);
      assert.ok(inspectData.ordinaryBlocksNote.includes("world_inspect_block"));

      // Invalid region_inspect calls -> INVALID_ARGUMENT
      for (const badArgs of [
        {},
        { regionIds: [] },
        { regionIds: ["w-1f"], deviceFilter: { category: "invalid" } },
        { regionIds: ["w-1f"], limit: 101 },
        { regionIds: ["w-1f"], page: -1 },
      ]) {
        const res = await client.callTool({ name: "region_inspect", arguments: badArgs });
        assert.equal(isToolError(res), true);
        assert.equal((parseJsonResult(res).error as { code?: string })?.code, "INVALID_ARGUMENT");
      }

      const missingRes = await client.callTool({
        name: "region_inspect",
        arguments: { regionIds: ["nonexistent"] },
      });
      assert.equal(isToolError(missingRes), true);
      assert.equal((parseJsonResult(missingRes).error as { code?: string })?.code, "NOT_FOUND");
    } finally {
      await Promise.all([client.close(), server.close()]);
      rmSync(workspaceDir, { recursive: true, force: true });
    }
  });
});
