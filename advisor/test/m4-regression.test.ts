import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { AdvisorService } from "../src/advisor-service.js";
import { AimMcpDataSource } from "../src/aim-mcp-data-source.js";
import { KNOWN_INVENTORY_SCOPES } from "../src/contracts.js";
import { AdvisorError } from "../src/errors.js";
import { createMcpServer, resolveDataSourceMode } from "../src/mcp-server.js";
import { MockDataSource } from "../src/mock-data-source.js";
import { computeWorkspaceId } from "../src/workspace.js";

function readFixtureText(name: string): string {
  // Compiled tests live in dist/test/, so fixtures are two levels up in test/fixtures/m4/.
  return readFileSync(new URL(`../../test/fixtures/m4/${name}`, import.meta.url), "utf8");
}

function readFixtureJson<T>(name: string): T {
  return JSON.parse(readFixtureText(name)) as T;
}

interface FakeUpstreamConfig {
  serverName?: string | null;
  statusJson: Record<string, unknown>;
  knowledgeJson: Record<string, unknown>;
  tools: Array<{ name: string }>;
  inventoryText?: string;
  recipeText?: string;
  delayMs?: number;
}

function createFixtureFetch(cfg: FakeUpstreamConfig): typeof fetch {
  return async (_input, init) => {
    if (cfg.delayMs && cfg.delayMs > 0) {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, cfg.delayMs);
        init?.signal?.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            const err = new Error("Aborted");
            err.name = "AbortError";
            reject(err);
          },
          { once: true }
        );
      });
    }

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
              name: cfg.serverName === null ? undefined : cfg.serverName ?? "mineagent-bridge",
              version: "0.2.0",
            },
          },
        }),
        {
          status: 200,
          headers: { "mcp-session-id": "m4-mcp-sid" },
        }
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
          result: { tools: cfg.tools },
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
            result: { content: [{ type: "text", text: JSON.stringify(cfg.statusJson) }] },
          }),
          { status: 200 }
        );
      }
      if (name === "mc_knowledge") {
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: { content: [{ type: "text", text: JSON.stringify(cfg.knowledgeJson) }] },
          }),
          { status: 200 }
        );
      }
      if (name === "mc_inventory") {
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: { content: [{ type: "text", text: cfg.inventoryText ?? "" }] },
          }),
          { status: 200 }
        );
      }
      if (name === "mc_recipe") {
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: { content: [{ type: "text", text: cfg.recipeText ?? "" }] },
          }),
          { status: 200 }
        );
      }
      if (name === "mc_quests") {
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: { content: [{ type: "text", text: "team: PlayerA (00000000-0000-0000-0000-0000000000a1)\n" }] },
          }),
          { status: 200 }
        );
      }
    }
    return new Response("not found", { status: 404 });
  };
}

async function withMcp(service: AdvisorService, fn: (client: Client) => Promise<void>, enableClientUiTools = true) {
  const server = createMcpServer(service, { enableClientUiTools });
  const client = new Client({ name: "m4-test-client", version: "0.2.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    await fn(client);
  } finally {
    await Promise.all([client.close(), server.close()]);
  }
}

function parseToolPayload(res: Awaited<ReturnType<Client["callTool"]>>): Record<string, unknown> {
  assert.ok("content" in res && Array.isArray(res.content));
  const first = res.content[0];
  assert.ok(first && first.type === "text");
  return JSON.parse(first.text) as Record<string, unknown>;
}

function isErrorResult(res: Awaited<ReturnType<Client["callTool"]>>): boolean {
  return "isError" in res && res.isError === true;
}

describe("M4.1 three-path isolation and anti-misconnection", () => {
  function fixtureSource(bridgeMode: "bridge" | "auto", serverName: string | null, bridge: unknown) {
    return new AimMcpDataSource({
      bridgeMode,
      url: "http://127.0.0.1:38122/mcp",
      instancePath: "C:\nonexistent-m4-instance",
      fetchFn: createFixtureFetch({
        serverName,
        statusJson: { ...readFixtureJson<object>("bridge-status-normal.json"), bridge },
        knowledgeJson: readFixtureJson("knowledge-full.json"),
        tools: readFixtureJson("tools-list-bridge.json"),
      }),
    });
  }

  it("requires positive Bridge identity and rejects conflicting status fields", async () => {
    for (const source of [
      fixtureSource("bridge", null, {}),
      fixtureSource("bridge", "mineagent-bridge", { id: "agentinminecraft" }),
      fixtureSource("bridge", "mineagent-bridge", { name: "legacy" }),
      fixtureSource("auto", "agentinminecraft", { id: "mineagent" }),
    ]) {
      await assert.rejects(source.getProfile(), { code: "BRIDGE_OFFLINE" });
    }
  });

  it("accepts either positive marker and reports the detected source in auto mode", async () => {
    for (const source of [
      fixtureSource("bridge", null, { id: "mineagent" }),
      fixtureSource("auto", null, { name: "mineagent-bridge" }),
      fixtureSource("auto", "mineagent-bridge", {}),
    ]) {
      assert.equal((await source.getProfile()).source, "native_bridge");
      assert.equal(source.kind, "native_bridge");
      assert.equal((await source.getInventory()).source, "native_bridge");
    }
  });

  it("retries failed discovery within the same session and caches only valid tools", async () => {
    const upstream = createFixtureFetch({
      statusJson: readFixtureJson("bridge-status-normal.json"),
      knowledgeJson: readFixtureJson("knowledge-full.json"),
      tools: readFixtureJson("tools-list-bridge.json"),
      inventoryText: readFixtureText("inventory-save-a.txt"),
    });
    const failures = [
      new Response(null, { status: 503 }),
      Response.json({ error: { code: -32603, message: "Temporary failure" } }),
      Response.json({ result: { tools: [{ name: null }] } }),
    ];
    let attempts = 0;
    const source = new AimMcpDataSource({
      bridgeMode: "bridge",
      url: "http://127.0.0.1:38122/mcp",
      instancePath: "C:\nonexistent-m4-instance",
      fetchFn: async (input, init) => {
        if (JSON.parse(String(init?.body)).method === "tools/list") {
          const failure = failures[attempts++];
          if (failure) return failure;
        }
        return upstream(input, init);
      },
    });
    for (let i = 0; i < failures.length; i++) {
      await assert.rejects(source.getInventory(), { code: "BRIDGE_OFFLINE" });
    }
    assert.ok((await source.getInventory()).data.items.length > 0);
    assert.ok((await source.getProfile()).data.capabilities.includes("recipes.query"));
    assert.equal(attempts, failures.length + 1);
  });

  it("resolveDataSourceMode normalizes valid modes and rejects unknown values", () => {
    assert.equal(resolveDataSourceMode(undefined), "mock");
    assert.equal(resolveDataSourceMode(""), "mock");
    assert.equal(resolveDataSourceMode("   "), "mock");
    assert.equal(resolveDataSourceMode("mock"), "mock");
    assert.equal(resolveDataSourceMode("MOCK"), "mock");
    assert.equal(resolveDataSourceMode("aim"), "aim");
    assert.equal(resolveDataSourceMode("bridge"), "bridge");
    assert.equal(resolveDataSourceMode("native_bridge"), "bridge");

    for (const invalid of ["legacy", "http", "unknown"]) {
      assert.throws(
        () => resolveDataSourceMode(invalid),
        (err: unknown) => err instanceof AdvisorError && err.code === "INVALID_ARGUMENT"
      );
    }
  });

  it("exposes source=native_bridge for MineAgent Bridge and rejects legacy AIM endpoint", async () => {
    const bridgeStatus = readFixtureJson<Record<string, unknown>>("bridge-status-normal.json");
    const legacyStatus = readFixtureJson<Record<string, unknown>>("aim-legacy-status.json");
    const knowledge = readFixtureJson<Record<string, unknown>>("knowledge-full.json");
    const bridgeTools = readFixtureJson<Array<{ name: string }>>("tools-list-bridge.json");
    const legacyTools = readFixtureJson<Array<{ name: string }>>("tools-list-legacy-aim.json");
    const invText = readFixtureText("inventory-save-a.txt");

    const okSource = new AimMcpDataSource({
      bridgeMode: "bridge",
      url: "http://127.0.0.1:38122/mcp",
      token: "bridge-token",
      instancePath: "C:\\nonexistent-m4-instance",
      fetchFn: createFixtureFetch({
        serverName: "mineagent-bridge",
        statusJson: bridgeStatus,
        knowledgeJson: knowledge,
        tools: bridgeTools,
        inventoryText: invText,
      }),
    });
    const okService = new AdvisorService(okSource, undefined, { enableClientUiTools: true });
    const profile = await okService.packGetProfile();
    assert.equal(profile.source, "native_bridge");
    assert.equal(profile.data.coverage.notes?.[0]?.includes("MineAgent Bridge"), true);

    const ctx = await okService.worldGetPlayerContext(profile.sessionId);
    assert.deepEqual(ctx.data.lookingAt, { blockId: "minecraft:furnace", x: 102, y: 64, z: -18 });
    assert.equal(ctx.data.gamePaused, false);

    // Bridge mode must reject a server claiming to be legacy AIM.
    const wrongSource = new AimMcpDataSource({
      bridgeMode: "bridge",
      url: "http://127.0.0.1:38121/mcp",
      token: "aim-token",
      instancePath: "C:\\nonexistent-m4-instance",
      fetchFn: createFixtureFetch({
        serverName: "agentinminecraft",
        statusJson: legacyStatus,
        knowledgeJson: knowledge,
        tools: legacyTools,
        inventoryText: invText,
      }),
    });
    await assert.rejects(
      () => wrongSource.getProfile(),
      (err: unknown) => err instanceof AdvisorError && err.code === "BRIDGE_OFFLINE"
    );
  });

  it("exposes source=aim_mcp for legacy AIM and rejects MineAgent Bridge endpoint", async () => {
    const bridgeStatus = readFixtureJson<Record<string, unknown>>("bridge-status-normal.json");
    const legacyStatus = readFixtureJson<Record<string, unknown>>("aim-legacy-status.json");
    const knowledge = readFixtureJson<Record<string, unknown>>("knowledge-full.json");
    const bridgeTools = readFixtureJson<Array<{ name: string }>>("tools-list-bridge.json");
    const legacyTools = readFixtureJson<Array<{ name: string }>>("tools-list-legacy-aim.json");
    const invText = readFixtureText("inventory-save-a.txt");

    const okAim = new AimMcpDataSource({
      bridgeMode: "aim",
      url: "http://127.0.0.1:38121/mcp",
      token: "aim-token",
      instancePath: "C:\\nonexistent-m4-instance",
      fetchFn: createFixtureFetch({
        serverName: "agentinminecraft",
        statusJson: legacyStatus,
        knowledgeJson: knowledge,
        tools: legacyTools,
        inventoryText: invText,
      }),
    });
    const profile = await okAim.getProfile();
    assert.equal(profile.source, "aim_mcp");
    assert.equal(profile.data.coverage.notes?.[0]?.includes("AIM bridge"), true);

    const wrongAim = new AimMcpDataSource({
      bridgeMode: "aim",
      url: "http://127.0.0.1:38122/mcp",
      token: "bridge-token",
      instancePath: "C:\\nonexistent-m4-instance",
      fetchFn: createFixtureFetch({
        serverName: "mineagent-bridge",
        statusJson: bridgeStatus,
        knowledgeJson: knowledge,
        tools: bridgeTools,
        inventoryText: invText,
      }),
    });
    await assert.rejects(
      () => wrongAim.getProfile(),
      (err: unknown) => err instanceof AdvisorError && err.code === "BRIDGE_OFFLINE"
    );
  });

  it("isolates discovery pointers by bridgeMode using temp files", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mineagent-m4-disc-"));
    try {
      const missingPointer = join(dir, "missing-active.json");
      const bridgeSourceMissing = new AimMcpDataSource({
        bridgeMode: "bridge",
        activeJsonPath: missingPointer,
      });
      await assert.rejects(
        () => bridgeSourceMissing.getProfile(),
        (err: unknown) =>
          err instanceof AdvisorError &&
          err.code === "BRIDGE_OFFLINE" &&
          err.message.includes(".mineagent/active.json")
      );

      const aimSourceMissing = new AimMcpDataSource({
        bridgeMode: "aim",
        activeJsonPath: missingPointer,
      });
      await assert.rejects(
        () => aimSourceMissing.getProfile(),
        (err: unknown) =>
          err instanceof AdvisorError &&
          err.code === "BRIDGE_OFFLINE" &&
          err.message.includes(".mcagent/active.json")
      );

      const cfgDir = join(dir, "config");
      const bridgeCfg = join(dir, "mineagent.json");
      const aimCfg = join(dir, "agentinminecraft.json");
      const bridgePointer = join(dir, "bridge-active.json");
      const aimPointer = join(dir, "aim-active.json");
      writeFileSync(bridgeCfg, JSON.stringify({ host: "127.0.0.1", port: 38122, token: "b-tok" }));
      writeFileSync(aimCfg, JSON.stringify({ host: "127.0.0.1", port: 38121, token: "a-tok" }));
      writeFileSync(bridgePointer, JSON.stringify({ configPath: bridgeCfg, port: 38122 }));
      writeFileSync(aimPointer, JSON.stringify({ configPath: aimCfg, port: 38121 }));

      const seenUrls: string[] = [];
      const captureFetch: typeof fetch = async (input) => {
        seenUrls.push(String(input));
        return new Response("offline", { status: 503 });
      };

      const b = new AimMcpDataSource({
        bridgeMode: "bridge",
        activeJsonPath: bridgePointer,
        instancePath: cfgDir,
        fetchFn: captureFetch,
      });
      await assert.rejects(
        () => b.getProfile(),
        (err: unknown) => err instanceof AdvisorError && err.code === "BRIDGE_OFFLINE"
      );

      const a = new AimMcpDataSource({
        bridgeMode: "aim",
        activeJsonPath: aimPointer,
        instancePath: cfgDir,
        fetchFn: captureFetch,
      });
      await assert.rejects(
        () => a.getProfile(),
        (err: unknown) => err instanceof AdvisorError && err.code === "BRIDGE_OFFLINE"
      );

      assert.equal(seenUrls[0], "http://127.0.0.1:38122/mcp");
      assert.equal(seenUrls[1], "http://127.0.0.1:38121/mcp");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fails fast on invalid MINEAGENT_DATA_SOURCE over stdio subprocess", () => {
    const serverEntry = fileURLToPath(new URL("../src/mcp-server.js", import.meta.url));
    const proc = spawnSync(process.execPath, [serverEntry], {
      env: { ...process.env, MINEAGENT_DATA_SOURCE: "invalid-mode" },
      input: "",
      encoding: "utf8",
      timeout: 5000,
    });
    assert.notEqual(proc.status, 0);
    assert.match(proc.stderr, /MINEAGENT_DATA_SOURCE/);
  });
});

describe("M4.2 inventory scope validation and capability dispatch", () => {
  it("enforces scope rules on both legacy AIM and MineAgent Bridge (direct + BOM + MCP)", async () => {
    const knowledge = readFixtureJson<Record<string, unknown>>("knowledge-full.json");
    const invText = readFixtureText("inventory-save-a.txt");
    const recipeText = readFixtureText("recipe-empty.txt");

    const cases = [
      {
        label: "legacy AIM",
        bridgeMode: "aim" as const,
        serverName: "agentinminecraft",
        statusJson: readFixtureJson<Record<string, unknown>>("aim-legacy-status.json"),
        tools: readFixtureJson<Array<{ name: string }>>("tools-list-legacy-aim.json"),
      },
      {
        label: "MineAgent Bridge",
        bridgeMode: "bridge" as const,
        serverName: "mineagent-bridge",
        statusJson: readFixtureJson<Record<string, unknown>>("bridge-status-normal.json"),
        tools: readFixtureJson<Array<{ name: string }>>("tools-list-bridge.json"),
      },
    ];

    for (const tc of cases) {
      const source = new AimMcpDataSource({
        bridgeMode: tc.bridgeMode,
        url: "http://127.0.0.1:38122/mcp",
        token: "tok",
        instancePath: "C:\\nonexistent-m4-instance",
        fetchFn: createFixtureFetch({
          serverName: tc.serverName,
          statusJson: tc.statusJson,
          knowledgeJson: knowledge,
          tools: tc.tools,
          inventoryText: invText,
          recipeText,
        }),
      });
      const service = new AdvisorService(source, undefined, { enableClientUiTools: true });

      await withMcp(service, async (client) => {
        // Default and explicit player_inventory succeed and return scope="player_inventory".
        for (const args of [{}, { scope: "player_inventory" }]) {
          const res = await client.callTool({ name: "storage_get_inventory", arguments: args });
          assert.equal(isErrorResult(res), false, `${tc.label}: expected ok for ${JSON.stringify(args)}`);
          const payload = parseToolPayload(res);
          const data = payload.data as { scope: string; items: Array<{ itemId: string; count: number }> };
          assert.equal(data.scope, "player_inventory");
          assert.equal(data.items[0]?.itemId, "minecraft:iron_ingot");
          assert.equal(data.items[0]?.count, 5);
        }

        // Known but unsupported scopes fail with CAPABILITY_UNAVAILABLE (never echo scope with player inventory).
        for (const scope of KNOWN_INVENTORY_SCOPES) {
          if (scope === "player_inventory") continue;
          const res = await client.callTool({ name: "storage_get_inventory", arguments: { scope } });
          assert.equal(isErrorResult(res), true, `${tc.label}: expected error for scope=${scope}`);
          const err = parseToolPayload(res).error as { code?: string };
          assert.equal(err?.code, "CAPABILITY_UNAVAILABLE", `${tc.label}: scope=${scope}`);
        }

        // Unknown / empty / wrong-case scopes fail with INVALID_ARGUMENT.
        for (const scope of ["", "   ", "unknown_scope", "PLAYER_INVENTORY"]) {
          const res = await client.callTool({ name: "storage_get_inventory", arguments: { scope } });
          assert.equal(isErrorResult(res), true, `${tc.label}: expected error for invalid scope=${JSON.stringify(scope)}`);
          assert.equal((parseToolPayload(res).error as { code?: string })?.code, "INVALID_ARGUMENT");
        }

        // BOM shares validation for both useVisibleInventory=true and false.
        for (const useVisibleInventory of [true, false]) {
          for (const inventoryScope of ["unknown_scope", ""]) {
            const res = await client.callTool({
              name: "bom_calculate",
              arguments: {
                targetItemId: "minecraft:bedrock",
                quantity: 1,
                useVisibleInventory,
                inventoryScope,
              },
            });
            assert.equal(isErrorResult(res), true, `${tc.label}: bom invalid scope`);
            assert.equal((parseToolPayload(res).error as { code?: string })?.code, "INVALID_ARGUMENT");
          }
        }

        // BOM with unsupported known scope fails with CAPABILITY_UNAVAILABLE when using inventory.
        const bomUnsupported = await client.callTool({
          name: "bom_calculate",
          arguments: {
            targetItemId: "minecraft:bedrock",
            quantity: 1,
            useVisibleInventory: true,
            inventoryScope: "nearby",
          },
        });
        assert.equal(isErrorResult(bomUnsupported), true, `${tc.label}: bom nearby unsupported`);
        assert.equal((parseToolPayload(bomUnsupported).error as { code?: string })?.code, "CAPABILITY_UNAVAILABLE");

        // BOM with player_inventory succeeds.
        const bomOk = await client.callTool({
          name: "bom_calculate",
          arguments: {
            targetItemId: "minecraft:bedrock",
            quantity: 1,
            useVisibleInventory: true,
            inventoryScope: "player_inventory",
          },
        });
        assert.equal(isErrorResult(bomOk), false, `${tc.label}: bom player_inventory ok`);
        assert.equal((parseToolPayload(bomOk).data as { inventoryScope: string }).inventoryScope, "player_inventory");
      });
    }
  });

  it("preserves MockDataSource supported scopes and validates unknown/unsupported scopes", async () => {
    const defaultMock = new MockDataSource("default");
    const defaultSvc = new AdvisorService(defaultMock);
    assert.equal((await defaultSvc.storageGetInventory()).data.scope, "player_inventory");
    assert.equal((await defaultSvc.storageGetInventory("player_inventory")).data.scope, "player_inventory");
    assert.equal((await defaultSvc.storageGetInventory("nearby")).data.scope, "nearby");
    for (const unsupported of ["base_chests", "ae2_network"]) {
      await assert.rejects(
        () => defaultSvc.storageGetInventory(unsupported),
        (err: unknown) => err instanceof AdvisorError && err.code === "CAPABILITY_UNAVAILABLE"
      );
    }
    // Default MockDataSource now supports "storage.regions", so omitting regionIds yields INVALID_ARGUMENT.
    await assert.rejects(
      () => defaultSvc.storageGetInventory("regions"),
      (err: unknown) => err instanceof AdvisorError && err.code === "INVALID_ARGUMENT"
    );
    for (const invalid of ["bogus", ""]) {
      await assert.rejects(
        () => defaultSvc.storageGetInventory(invalid),
        (err: unknown) => err instanceof AdvisorError && err.code === "INVALID_ARGUMENT"
      );
    }

    const altMock = new MockDataSource("same-name-alt");
    const altSvc = new AdvisorService(altMock);
    assert.equal((await altSvc.storageGetInventory()).data.scope, "base_chests");
    assert.equal((await altSvc.storageGetInventory("base_chests")).data.scope, "base_chests");
    for (const unsupported of ["player_inventory", "nearby"]) {
      await assert.rejects(
        () => altSvc.storageGetInventory(unsupported),
        (err: unknown) => err instanceof AdvisorError && err.code === "CAPABILITY_UNAVAILABLE"
      );
    }
    await assert.rejects(
      () => altSvc.storageGetInventory("bogus"),
      (err: unknown) => err instanceof AdvisorError && err.code === "INVALID_ARGUMENT"
    );

    const bomAltOk = await altSvc.bomCalculate({
      targetItemId: "pack:iron_plate",
      quantity: 4,
      inventoryScope: "base_chests",
    });
    assert.equal(bomAltOk.data.inventoryScope, "base_chests");

    await assert.rejects(
      () =>
        altSvc.bomCalculate({
          targetItemId: "pack:iron_plate",
          quantity: 4,
          inventoryScope: "nearby",
        }),
      (err: unknown) => err instanceof AdvisorError && err.code === "CAPABILITY_UNAVAILABLE"
    );
    await assert.rejects(
      () =>
        altSvc.bomCalculate({
          targetItemId: "pack:iron_plate",
          quantity: 4,
          inventoryScope: "bogus",
        }),
      (err: unknown) => err instanceof AdvisorError && err.code === "INVALID_ARGUMENT"
    );
  });
});

describe("M4.5 fixture-driven edge cases", () => {
  it("reports CAPABILITY_UNAVAILABLE when upstream tools are missing", async () => {
    const source = new AimMcpDataSource({
      bridgeMode: "bridge",
      url: "http://127.0.0.1:38122/mcp",
      token: "tok",
      instancePath: "C:\\nonexistent-m4-instance",
      fetchFn: createFixtureFetch({
        serverName: "mineagent-bridge",
        statusJson: readFixtureJson<Record<string, unknown>>("bridge-status-normal.json"),
        knowledgeJson: readFixtureJson<Record<string, unknown>>("knowledge-full.json"),
        tools: readFixtureJson<Array<{ name: string }>>("tools-list-missing-tools.json"),
      }),
    });
    const service = new AdvisorService(source, undefined, { enableClientUiTools: true });

    const profile = await service.packGetProfile();
    assert.deepEqual(profile.data.capabilities, ["player.state"]);

    await assert.rejects(
      () => service.storageGetInventory(undefined, profile.sessionId),
      (err: unknown) => err instanceof AdvisorError && err.code === "CAPABILITY_UNAVAILABLE"
    );
    await assert.rejects(
      () => service.recipeLookup({ sessionId: profile.sessionId, itemKey: "minecraft:iron_ingot" }),
      (err: unknown) => err instanceof AdvisorError && err.code === "CAPABILITY_UNAVAILABLE"
    );
    await assert.rejects(
      () => service.questPlanPath({ sessionId: profile.sessionId }),
      (err: unknown) => err instanceof AdvisorError && err.code === "CAPABILITY_UNAVAILABLE"
    );
    await assert.rejects(
      () => service.uiJeiBookmark({ action: "add", itemId: "minecraft:iron_ingot", sessionId: profile.sessionId }),
      (err: unknown) => err instanceof AdvisorError && err.code === "CAPABILITY_UNAVAILABLE"
    );
  });

  it("handles empty inventory and empty recipe responses cleanly", async () => {
    const source = new AimMcpDataSource({
      bridgeMode: "bridge",
      url: "http://127.0.0.1:38122/mcp",
      token: "tok",
      instancePath: "C:\\nonexistent-m4-instance",
      fetchFn: createFixtureFetch({
        serverName: "mineagent-bridge",
        statusJson: readFixtureJson<Record<string, unknown>>("bridge-status-normal.json"),
        knowledgeJson: readFixtureJson<Record<string, unknown>>("knowledge-full.json"),
        tools: readFixtureJson<Array<{ name: string }>>("tools-list-bridge.json"),
        inventoryText: readFixtureText("inventory-empty.txt"),
        recipeText: readFixtureText("recipe-empty.txt"),
      }),
    });
    const service = new AdvisorService(source);

    const inv = await service.storageGetInventory();
    assert.deepEqual(inv.data.items, []);
    assert.equal(inv.data.complete, false);

    const rec = await service.recipeLookup({ itemKey: "minecraft:bedrock" });
    assert.deepEqual(rec.data.items, []);
    assert.equal(rec.data.unparsedCount, 0);
  });

  it("propagates TIMEOUT over both AdvisorService and MCP server", async () => {
    const source = new AimMcpDataSource({
      bridgeMode: "bridge",
      url: "http://127.0.0.1:38122/mcp",
      token: "tok",
      timeoutMs: 30,
      instancePath: "C:\\nonexistent-m4-instance",
      fetchFn: createFixtureFetch({
        serverName: "mineagent-bridge",
        statusJson: readFixtureJson<Record<string, unknown>>("bridge-status-normal.json"),
        knowledgeJson: readFixtureJson<Record<string, unknown>>("knowledge-full.json"),
        tools: readFixtureJson<Array<{ name: string }>>("tools-list-bridge.json"),
        delayMs: 200,
      }),
    });
    const service = new AdvisorService(source);

    await assert.rejects(
      () => service.packGetProfile(),
      (err: unknown) => err instanceof AdvisorError && err.code === "TIMEOUT"
    );

    await withMcp(service, async (client) => {
      const res = await client.callTool({ name: "pack_get_profile", arguments: {} });
      assert.equal(isErrorResult(res), true);
      assert.equal((parseToolPayload(res).error as { code?: string })?.code, "TIMEOUT");
    });
  });

  it("preserves lookingAt and gamePaused=true from paused bridge fixture", async () => {
    const source = new AimMcpDataSource({
      bridgeMode: "bridge",
      url: "http://127.0.0.1:38122/mcp",
      token: "tok",
      instancePath: "C:\\nonexistent-m4-instance",
      fetchFn: createFixtureFetch({
        serverName: "mineagent-bridge",
        statusJson: readFixtureJson<Record<string, unknown>>("bridge-status-paused.json"),
        knowledgeJson: readFixtureJson<Record<string, unknown>>("knowledge-full.json"),
        tools: readFixtureJson<Array<{ name: string }>>("tools-list-bridge.json"),
        inventoryText: readFixtureText("inventory-save-a.txt"),
      }),
    });
    const service = new AdvisorService(source);
    const ctx = await service.worldGetPlayerContext();
    assert.equal(ctx.data.gamePaused, true);
    assert.deepEqual(ctx.data.lookingAt, { blockId: "minecraft:furnace", x: 102, y: 64, z: -18 });
  });

  it("isolates Save A and same-name Save B from save-a-b-spec.json", () => {
    const spec = readFixtureJson<{
      saveA: {
        displayName: string;
        instancePath: string;
        savePath: string;
        saveFingerprint: string;
        expectedTotals: {
          warehouse1fIron: number;
          warehouse1fPlusOverlapIron: number;
          bothFloorsIron: number;
          hopperDeficit1fOnly: number;
          hopperDeficit1fPlusPlayer: number;
          hopperDeficitBothFloorsPlusPlayer: number;
        };
      };
      saveB: {
        displayName: string;
        instancePath: string;
        savePath: string;
        saveFingerprint: string;
      };
    }>("save-a-b-spec.json");

    assert.equal(spec.saveA.displayName, spec.saveB.displayName);
    const idA = computeWorkspaceId(spec.saveA);
    const idB = computeWorkspaceId(spec.saveB);
    assert.notEqual(idA, idB);

    assert.equal(spec.saveA.expectedTotals.warehouse1fIron, 23);
    assert.equal(spec.saveA.expectedTotals.warehouse1fPlusOverlapIron, 23);
    assert.equal(spec.saveA.expectedTotals.bothFloorsIron, 34);
    assert.equal(spec.saveA.expectedTotals.hopperDeficit1fOnly, 17);
    assert.equal(spec.saveA.expectedTotals.hopperDeficit1fPlusPlayer, 12);
    assert.equal(spec.saveA.expectedTotals.hopperDeficitBothFloorsPlusPlayer, 1);
  });
});
