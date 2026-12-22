import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { AdvisorService } from "../src/advisor-service.js";
import { READ_ONLY_TOOL_NAMES, type GameDataSource } from "../src/contracts.js";
import { createMcpServer } from "../src/mcp-server.js";
import { MockDataSource } from "../src/mock-data-source.js";

async function withMcpClient(
  fn: (ctx: { source: MockDataSource; client: Client }) => Promise<void>
): Promise<void> {
  const source = new MockDataSource("default");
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
      assert.deepEqual(names, [...READ_ONLY_TOOL_NAMES]);
      assert.equal(nameSet.size, 6);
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
        { name: "recipe_lookup", arguments: { itemKey: "铁板", dataRevision: expectedRevision } },
        { name: "storage_get_inventory", arguments: {} },
        { name: "bom_calculate", arguments: { targetItemId: "pack:iron_plate", quantity: 10 } },
        { name: "quest_plan_path", arguments: {} },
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
});
