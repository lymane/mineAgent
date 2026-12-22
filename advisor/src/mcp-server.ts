import { pathToFileURL } from "node:url";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { AdvisorService } from "./advisor-service.js";
import { AdvisorError } from "./errors.js";
import { MockDataSource } from "./mock-data-source.js";

const TOOL_DEFINITIONS = [
  {
    name: "pack_get_profile",
    description:
      "Get active singleplayer world identity (worldId, sessionId, dataRevision), MC/loader versions, mod list, recipe coverage notes, and capabilities within the top-level DataEnvelope. Singleplayer only; fails with NOT_SINGLEPLAYER when open to LAN, or SESSION_EXPIRED if sessionId is stale.",
    inputSchema: {
      type: "object",
      properties: { sessionId: { type: "string" } },
    },
  },
  {
    name: "world_get_player_context",
    description:
      "Get player dimension, coordinates, main hand item, and block under crosshair within the DataEnvelope (worldId, sessionId, dataRevision). Singleplayer only; fails with NOT_SINGLEPLAYER, SESSION_EXPIRED, or CAPABILITY_UNAVAILABLE.",
    inputSchema: {
      type: "object",
      properties: { sessionId: { type: "string" } },
    },
  },
  {
    name: "recipe_lookup",
    description:
      "Query active recipes by item ID or localized name, bound to worldId, sessionId, and dataRevision, returning recipe coverage and unparsedCount. Singleplayer only; fails with SESSION_EXPIRED on stale sessionId or dataRevision, INVALID_ARGUMENT on invalid parameters, NOT_SINGLEPLAYER, or CAPABILITY_UNAVAILABLE.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string" },
        dataRevision: { type: "number" },
        itemKey: { type: "string" },
        cursor: { type: "string" },
        limit: { type: "number" },
      },
    },
  },
  {
    name: "storage_get_inventory",
    description:
      "Get visible inventory snapshot for a scope along with omittedScopes and completeness flag within the DataEnvelope (worldId, sessionId, dataRevision). Singleplayer only; fails with NOT_SINGLEPLAYER, SESSION_EXPIRED, INVALID_ARGUMENT, or CAPABILITY_UNAVAILABLE.",
    inputSchema: {
      type: "object",
      properties: {
        scope: { type: "string" },
        sessionId: { type: "string" },
      },
    },
  },
  {
    name: "bom_calculate",
    description:
      "Calculate recursive bill of materials, batch surplus, catalysts, probabilistic byproducts, net deficits, and recipeSelections bound to worldId, sessionId, and dataRevision, with optional one-shot preferredRecipes keyed by makeItemKey(itemId, componentsKey) and omittedScopes visibility metadata. Singleplayer only; fails with INVALID_ARGUMENT, SESSION_EXPIRED on stale sessionId/dataRevision or mid-flight world change, NOT_SINGLEPLAYER, or CAPABILITY_UNAVAILABLE.",
    inputSchema: {
      type: "object",
      required: ["targetItemId", "quantity"],
      properties: {
        targetItemId: { type: "string" },
        targetComponentsKey: { type: "string" },
        quantity: { type: "number" },
        sessionId: { type: "string" },
        dataRevision: { type: "number" },
        useVisibleInventory: { type: "boolean" },
        inventoryScope: { type: "string" },
        preferredRecipes: { type: "object", additionalProperties: { type: "string" } },
        stopAtItems: { type: "array", items: { type: "string" } },
        maxSteps: { type: "number" },
      },
    },
  },
  {
    name: "quest_plan_path",
    description:
      "Read and optionally filter team quest progress (Java long IDs preserved as strings) by targetQuestId (prerequisite closure), chapter, or frontierOnly within the DataEnvelope (worldId, sessionId, dataRevision). Singleplayer only; fails with NOT_FOUND if quest data is absent or targetQuestId is unknown, CAPABILITY_UNAVAILABLE if quest mod is missing, INVALID_ARGUMENT, NOT_SINGLEPLAYER, or SESSION_EXPIRED.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string" },
        targetQuestId: { type: "string" },
        chapter: { type: "string" },
        frontierOnly: { type: "boolean" },
      },
    },
  },
];

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function optionalString(args: Record<string, unknown>, key: string): string | undefined {
  const val = args[key];
  if (val === undefined) return undefined;
  if (typeof val !== "string") {
    throw new AdvisorError("INVALID_ARGUMENT", `"${key}" must be a string.`);
  }
  return val;
}

function optionalNonEmptyString(args: Record<string, unknown>, key: string): string | undefined {
  const val = optionalString(args, key);
  if (val === undefined) return undefined;
  if (val.trim().length === 0) {
    throw new AdvisorError("INVALID_ARGUMENT", `"${key}" must be a non-empty string.`);
  }
  return val;
}

function requiredNonEmptyString(args: Record<string, unknown>, key: string): string {
  const val = args[key];
  if (typeof val !== "string" || val.trim().length === 0) {
    throw new AdvisorError("INVALID_ARGUMENT", `"${key}" must be a non-empty string.`);
  }
  return val;
}

function requiredNonNegativeNumber(args: Record<string, unknown>, key: string): number {
  const val = args[key];
  if (typeof val !== "number" || !Number.isFinite(val) || val < 0) {
    throw new AdvisorError("INVALID_ARGUMENT", `"${key}" must be a finite non-negative number.`);
  }
  return val;
}

function optionalBoolean(args: Record<string, unknown>, key: string): boolean | undefined {
  const val = args[key];
  if (val === undefined) return undefined;
  if (typeof val !== "boolean") {
    throw new AdvisorError("INVALID_ARGUMENT", `"${key}" must be a boolean.`);
  }
  return val;
}

function optionalNonNegativeInt(args: Record<string, unknown>, key: string): number | undefined {
  const val = args[key];
  if (val === undefined) return undefined;
  if (typeof val !== "number" || !Number.isInteger(val) || val < 0) {
    throw new AdvisorError("INVALID_ARGUMENT", `"${key}" must be a non-negative integer.`);
  }
  return val;
}

function optionalPositiveInt(args: Record<string, unknown>, key: string): number | undefined {
  const val = args[key];
  if (val === undefined) return undefined;
  if (typeof val !== "number" || !Number.isInteger(val) || val <= 0) {
    throw new AdvisorError("INVALID_ARGUMENT", `"${key}" must be a positive integer.`);
  }
  return val;
}

function optionalStringArray(args: Record<string, unknown>, key: string): string[] | undefined {
  const val = args[key];
  if (val === undefined) return undefined;
  if (!Array.isArray(val) || !val.every((item) => typeof item === "string")) {
    throw new AdvisorError("INVALID_ARGUMENT", `"${key}" must be an array of strings.`);
  }
  return val;
}

function optionalPreferredRecipes(
  args: Record<string, unknown>,
  key: string
): Record<string, string> | undefined {
  const val = args[key];
  if (val === undefined) return undefined;
  if (!isPlainObject(val)) {
    throw new AdvisorError("INVALID_ARGUMENT", `"${key}" must be a plain object mapping itemKey to recipeId.`);
  }
  const validated: Record<string, string> = {};
  for (const [entryKey, entryVal] of Object.entries(val)) {
    const trimmedKey = entryKey.trim();
    if (!trimmedKey) {
      throw new AdvisorError("INVALID_ARGUMENT", `"${key}" keys must be non-empty strings.`);
    }
    if (typeof entryVal !== "string" || entryVal.trim().length === 0) {
      throw new AdvisorError("INVALID_ARGUMENT", `"${key}.${entryKey}" must be a non-empty string.`);
    }
    validated[trimmedKey] = entryVal.trim();
  }
  return validated;
}

function asJsonResult(payload: unknown, isError = false) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
    isError,
  };
}

export function createMcpServer(service: AdvisorService): Server {
  const server = new Server(
    { name: "mineagent-advisor", version: "0.1.0" },
    { capabilities: { tools: {} } }
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: TOOL_DEFINITIONS,
  }));

  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const { name, arguments: rawArgs } = req.params;

    try {
      service.assertToolAllowed(name);

      if (rawArgs !== undefined && !isPlainObject(rawArgs)) {
        throw new AdvisorError("INVALID_ARGUMENT", "Tool arguments must be a plain JSON object.");
      }
      const args = rawArgs ?? {};

      switch (name) {
        case "pack_get_profile":
          return asJsonResult(await service.packGetProfile(optionalString(args, "sessionId")));
        case "world_get_player_context":
          return asJsonResult(await service.worldGetPlayerContext(optionalString(args, "sessionId")));
        case "recipe_lookup":
          return asJsonResult(
            await service.recipeLookup({
              sessionId: optionalString(args, "sessionId"),
              dataRevision: optionalNonNegativeInt(args, "dataRevision"),
              itemKey: optionalString(args, "itemKey"),
              cursor: optionalString(args, "cursor"),
              limit: optionalPositiveInt(args, "limit"),
            })
          );
        case "storage_get_inventory":
          return asJsonResult(
            await service.storageGetInventory(
              optionalString(args, "scope"),
              optionalString(args, "sessionId")
            )
          );
        case "bom_calculate":
          return asJsonResult(
            await service.bomCalculate({
              targetItemId: requiredNonEmptyString(args, "targetItemId"),
              targetComponentsKey: optionalString(args, "targetComponentsKey"),
              quantity: requiredNonNegativeNumber(args, "quantity"),
              sessionId: optionalString(args, "sessionId"),
              dataRevision: optionalNonNegativeInt(args, "dataRevision"),
              useVisibleInventory: optionalBoolean(args, "useVisibleInventory"),
              inventoryScope: optionalString(args, "inventoryScope"),
              preferredRecipes: optionalPreferredRecipes(args, "preferredRecipes"),
              stopAtItems: optionalStringArray(args, "stopAtItems"),
              maxSteps: optionalNonNegativeInt(args, "maxSteps"),
            })
          );
        case "quest_plan_path":
          return asJsonResult(
            await service.questPlanPath({
              sessionId: optionalString(args, "sessionId"),
              targetQuestId: optionalNonEmptyString(args, "targetQuestId"),
              chapter: optionalNonEmptyString(args, "chapter"),
              frontierOnly: optionalBoolean(args, "frontierOnly"),
            })
          );
      }
    } catch (error) {
      if (error instanceof AdvisorError) {
        return asJsonResult({ error: error.toPayload() }, true);
      }
      return asJsonResult(
        { error: { code: "INVALID_ARGUMENT", message: error instanceof Error ? error.message : String(error) } },
        true
      );
    }
  });

  return server;
}

const isMain = process.argv[1] ? import.meta.url === pathToFileURL(process.argv[1]).href : false;
if (isMain) {
  const source = new MockDataSource("default");
  const service = new AdvisorService(source);
  const server = createMcpServer(service);
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
