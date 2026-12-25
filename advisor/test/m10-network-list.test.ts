import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { AdvisorService } from "../src/advisor-service.js";
import { AimMcpDataSource } from "../src/aim-mcp-data-source.js";
import { AdvisorError } from "../src/errors.js";
import { createMcpServer } from "../src/mcp-server.js";
import { MockDataSource } from "../src/mock-data-source.js";

function withTempWorkspace<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "mineagent-m10-"));
  return fn(dir).finally(() => {
    rmSync(dir, { recursive: true, force: true });
  });
}

describe("M10 Storage Network Discovery, Aliases & Capabilities", () => {
  it("lists main and subnetworks, binds persistent aliases isolated by worldId, and detects pivotChanged", async () => {
    await withTempWorkspace(async (workspaceDir) => {
      const source = new MockDataSource("default");
      const service = new AdvisorService(source, undefined, { workspaceDir });

      const initial = await service.storageNetworkList({});
      assert.equal(initial.data.networks.length, 2);
      assert.equal(initial.data.aliasRevision, 0);
      assert.equal(initial.data.networks[0]!.pathing.controllerState, "CONTROLLER_ONLINE");
      assert.equal(initial.data.networks[1]!.pathing.controllerState, "CONTROLLER_CONFLICT");

      const bound = await service.storageNetworkList({
        action: "bind_alias",
        networkId: "ae2:minecraft:overworld:112,66,-20",
        name: "主 ME 网",
        expectedRevision: 0,
      });
      assert.equal(bound.data.aliasRevision, 1);
      assert.equal(bound.data.networks[0]!.name, "主 ME 网");
      assert.equal(bound.data.networks[0]!.aliasMatchedBy, "networkId");
      assert.equal(bound.data.networks[0]!.pivotChanged, false);

      // Optimistic concurrency conflict on stale revision
      await assert.rejects(
        () =>
          service.storageNetworkList({
            action: "bind_alias",
            networkId: "ae2:minecraft:overworld:140,66,-20",
            name: "冲突子网",
            expectedRevision: 0,
          }),
        (err: unknown) => err instanceof AdvisorError && err.code === "CONFLICT"
      );

      // Restart same world -> alias persists
      source.restartWorld();
      const afterRestart = await service.storageNetworkList({});
      assert.equal(afterRestart.data.aliasRevision, 1);
      assert.equal(afterRestart.data.networks[0]!.name, "主 ME 网");

      // Different world (same-name-alt-save) must NOT see the alias
      source.switchScenario("same-name-alt-save");
      const otherSave = await service.storageNetworkList({});
      assert.equal(otherSave.data.aliasRevision, 0);
      assert.equal(otherSave.data.aliases.length, 0);
      assert.equal(otherSave.data.networks[0]!.name, undefined);

      // Switch back and delete alias
      source.switchScenario("default");
      const deleted = await service.storageNetworkList({
        action: "delete_alias",
        networkId: "ae2:minecraft:overworld:112,66,-20",
        expectedRevision: 1,
      });
      assert.equal(deleted.data.aliasRevision, 2);
      assert.equal(deleted.data.aliases.length, 0);
    });
  });

  it("maps AimMcpDataSource bridge.storage capabilities and mc_network_list responses", async () => {
    await withTempWorkspace(async (workspaceDir) => {
      const instanceDir = mkdtempSync(join(tmpdir(), "mineagent-m10-inst-"));
      try {
        let currentPivot = { dimension: "minecraft:overworld", x: 112, y: 66, z: -20 };
        const fakeFetch: typeof fetch = async (_url, init) => {
          const body = JSON.parse(String(init?.body ?? "{}")) as {
            id?: number;
            method?: string;
            params?: { name?: string; arguments?: Record<string, unknown> };
          };

          if (body.method === "initialize") {
            return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id ?? 1, result: {} }), {
              status: 200,
              headers: { "mcp-session-id": "bridge-m10-sid" },
            });
          }
          if (body.method === "notifications/initialized") {
            return new Response("", { status: 202 });
          }
          if (body.method === "tools/list") {
            return new Response(
              JSON.stringify({
                jsonrpc: "2.0",
                id: 1,
                result: {
                  tools: [
                    { name: "mc_status" },
                    { name: "mc_knowledge" },
                    { name: "mc_inventory" },
                    { name: "mc_recipe" },
                    { name: "mc_network_list" },
                  ],
                },
              }),
              { status: 200 }
            );
          }

          const toolName = body.params?.name;
          if (toolName === "mc_status") {
            return new Response(
              JSON.stringify({
                jsonrpc: "2.0",
                id: 1,
                result: {
                  content: [
                    {
                      type: "text",
                      text: JSON.stringify({
                        dist: "client",
                        running: true,
                        tick: 1200,
                        openToLan: false,
                        dataRevision: 1,
                        world: "minecraft:overworld",
                        worldSessionId: "bridge-sess-1",
                        saveFolder: "ATM10SKY_Test",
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
                          allowCommands: false,
                          allowWrite: false,
                          storage: {
                            ae2Installed: true,
                            ae2Ready: true,
                            rs2Installed: false,
                            rs2Ready: false,
                          },
                        },
                      }),
                    },
                  ],
                },
              }),
              { status: 200 }
            );
          }

          if (toolName === "mc_knowledge") {
            return new Response(
              JSON.stringify({
                jsonrpc: "2.0",
                id: 1,
                result: {
                  content: [
                    {
                      type: "text",
                      text: JSON.stringify({
                        minecraft: "1.21.1",
                        bridgeVersion: "0.2.0",
                        mods: [
                          { id: "neoforge", version: "21.1.265" },
                          { id: "ae2", version: "19.2.17" },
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

          if (toolName === "mc_network_list") {
            return new Response(
              JSON.stringify({
                jsonrpc: "2.0",
                id: 1,
                result: {
                  content: [
                    {
                      type: "text",
                      text: JSON.stringify({
                        networkKind: "ae2",
                        discoveryMode: "anchor",
                        coverage: {
                          requestedChunks: 1,
                          loadedChunks: 1,
                          unloadedChunks: 0,
                          partialNetworkVisibility: false,
                        },
                        networks: [
                          {
                            networkId: "ae2:minecraft:overworld:112,66,-20",
                            networkKind: "ae2",
                            pivot: currentPivot,
                            energy: { powered: true, storedPower: 50000, maxStoredPower: 100000 },
                            pathing: {
                              booting: false,
                              controllerState: "CONTROLLER_ONLINE",
                              channelMode: "DEFAULT",
                              usedChannels: 8,
                            },
                            summary: {
                              nodeCount: 15,
                              unloadedNodes: 0,
                              driveCount: 1,
                              storageBusCount: 1,
                              patternProviderCount: 1,
                              craftingCpuCount: 1,
                            },
                            storageBuses: [],
                            discoverySources: ["anchor"],
                            partialNetworkVisibility: false,
                          },
                        ],
                      }),
                    },
                  ],
                },
              }),
              { status: 200 }
            );
          }

          throw new Error(`Unexpected tool ${toolName}`);
        };

        const source = new AimMcpDataSource({
          url: "http://127.0.0.1:38121/mcp",
          instancePath: instanceDir,
          fetchFn: fakeFetch,
          bridgeMode: "bridge",
        });
        const service = new AdvisorService(source, undefined, { workspaceDir });

        const profile = await service.packGetProfile();
        assert.equal(profile.data.capabilities.includes("storage.ae2"), true);
        assert.equal(profile.data.capabilities.includes("storage.rs"), false);

        await service.storageNetworkList({
          action: "bind_alias",
          x: 112,
          y: 66,
          z: -20,
          dimension: "minecraft:overworld",
          networkId: "ae2:minecraft:overworld:112,66,-20",
          name: "主网",
          expectedRevision: 0,
        });

        // Simulate grid pivot shift while networkId matches or anchor matches
        currentPivot = { dimension: "minecraft:overworld", x: 113, y: 66, z: -20 };
        const res = await service.storageNetworkList({ x: 112, y: 66, z: -20 });
        assert.equal(res.data.networks[0]!.name, "主网");
        assert.equal(res.data.networks[0]!.pivotChanged, true);
      } finally {
        rmSync(instanceDir, { recursive: true, force: true });
      }
    });
  });

  it("exposes storage_network_list over MCP and enforces CAPABILITY_UNAVAILABLE & NOT_SINGLEPLAYER", async () => {
    await withTempWorkspace(async (workspaceDir) => {
      const source = new MockDataSource("default");
      const service = new AdvisorService(source, undefined, { workspaceDir });
      const server = createMcpServer(service);
      const client = new Client({ name: "m10-mcp-test", version: "0.1.0" });
      const [cTrans, sTrans] = InMemoryTransport.createLinkedPair();
      await Promise.all([server.connect(sTrans), client.connect(cTrans)]);
      try {
        const res = await client.callTool({
          name: "storage_network_list",
          arguments: { action: "list" },
        });
        assert.equal("isError" in res && res.isError === true, false);
        const text = (res.content as Array<{ type: string; text: string }>)[0]!.text;
        const parsed = JSON.parse(text) as { data: { networks: unknown[] } };
        assert.equal(parsed.data.networks.length, 2);

        // LAN open -> NOT_SINGLEPLAYER
        source.setOpenToLan(true);
        const lanRes = await client.callTool({ name: "storage_network_list", arguments: {} });
        assert.equal("isError" in lanRes && lanRes.isError === true, true);
        const lanErr = JSON.parse(
          (lanRes.content as Array<{ type: string; text: string }>)[0]!.text
        ) as { error: { code: string } };
        assert.equal(lanErr.error.code, "NOT_SINGLEPLAYER");

        // Scenario without storage.ae2 -> CAPABILITY_UNAVAILABLE
        source.switchScenario("same-name-alt");
        const capRes = await client.callTool({ name: "storage_network_list", arguments: {} });
        assert.equal("isError" in capRes && capRes.isError === true, true);
        const capErr = JSON.parse(
          (capRes.content as Array<{ type: string; text: string }>)[0]!.text
        ) as { error: { code: string } };
        assert.equal(capErr.error.code, "CAPABILITY_UNAVAILABLE");
      } finally {
        await Promise.all([client.close(), server.close()]);
      }
    });
  });
});
