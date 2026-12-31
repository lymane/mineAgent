// Adapted from AgentInMinecraft v0.5.0-rc.3 (MIT License, Copyright (c) 2026 TomUWU)
package dev.mineagent.bridge;

import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonPrimitive;

import java.util.Collection;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.Set;

/** Ordered registry of MCP tools exposed by MineAgent Bridge. */
public final class ToolRegistry {
    private static final Set<String> READ_ONLY = Set.of(
            "mc_status", "mc_inventory", "mc_recipe", "mc_quests", "mc_knowledge",
            "mc_inspect_block", "mc_equipment", "mc_scan_nearby",
            "mc_scan_region", "mc_map_import_frontiers", "mc_network_list",
            "mc_network_inventory", "mc_network_patterns", "mc_network_jobs",
            "world_validate_multiblock");

    static boolean readsOnly(String name) {
        return READ_ONLY.contains(name);
    }

    private final Map<String, McpTool> tools = new LinkedHashMap<>();
    private final Map<String, Boolean> readOnlyHints = new LinkedHashMap<>();

    public void add(McpTool tool) {
        add(tool, readsOnly(tool.name()));
    }

    public void add(McpTool tool, boolean readOnly) {
        if (tools.containsKey(tool.name())) throw new IllegalArgumentException("duplicate tool: " + tool.name());
        JsonObject schema = tool.inputSchema().deepCopy();
        readOnlyHints.put(tool.name(), readOnly);
        tools.put(tool.name(), new McpTool() {
            @Override
            public String name() {
                return tool.name();
            }

            @Override
            public String description() {
                return tool.description();
            }

            @Override
            public JsonObject inputSchema() {
                return schema.deepCopy();
            }

            @Override
            public McpResult call(JsonObject args) throws Exception {
                JsonObject snapshot = args == null ? Json.obj() : args.deepCopy();
                String error = validateArgs(schema, snapshot);
                if (error != null) return McpResult.error("invalid arguments: " + error);
                return tool.call(snapshot);
            }
        });
    }

    private static String validateArgs(JsonObject schema, JsonObject args) {
        JsonElement reqEl = schema.get("required");
        if (reqEl != null && reqEl.isJsonArray()) {
            for (JsonElement r : reqEl.getAsJsonArray()) {
                String key = r.getAsString();
                if (!args.has(key) || args.get(key).isJsonNull()) {
                    return "missing required property '" + key + "'";
                }
            }
        }
        JsonObject props = Json.sub(schema, "properties");
        if (props != null) {
            for (Map.Entry<String, JsonElement> entry : args.entrySet()) {
                String key = entry.getKey();
                if (!props.has(key)) {
                    if (schema.has("additionalProperties") && !schema.get("additionalProperties").getAsBoolean()) {
                        return "unexpected property '" + key + "'";
                    }
                    continue;
                }
                JsonObject propSchema = props.getAsJsonObject(key);
                String expectedType = Json.str(propSchema, "type", null);
                JsonElement val = entry.getValue();
                if (expectedType == null || val.isJsonNull()) continue;
                if ("array".equals(expectedType)) {
                    if (!val.isJsonArray()) return "property '" + key + "' must be array";
                    continue;
                }
                if ("object".equals(expectedType)) {
                    if (!val.isJsonObject()) return "property '" + key + "' must be object";
                    continue;
                }
                if (!val.isJsonPrimitive()) {
                    return "property '" + key + "' must be " + expectedType;
                }
                JsonPrimitive prim = val.getAsJsonPrimitive();
                boolean ok = switch (expectedType) {
                    case "string" -> prim.isString();
                    case "boolean" -> prim.isBoolean();
                    case "integer" -> prim.isNumber() && Math.rint(prim.getAsDouble()) == prim.getAsDouble();
                    case "number" -> prim.isNumber();
                    default -> true;
                };
                if (!ok) return "property '" + key + "' must be " + expectedType;
            }
        }
        return null;
    }

    public McpResult call(String name, JsonObject args) throws Exception {
        McpTool tool = get(name);
        if (tool == null) return McpResult.error("unknown tool: " + name);
        return tool.call(args);
    }

    public McpTool get(String name) {
        return tools.get(name);
    }

    public Collection<McpTool> all() {
        return tools.values();
    }

    public JsonArray toJson() {
        JsonArray arr = Json.arr();
        for (McpTool t : tools.values()) {
            JsonObject o = Json.obj();
            o.addProperty("name", t.name());
            o.addProperty("description", t.description());
            o.add("inputSchema", t.inputSchema());
            JsonObject annotations = Json.obj();
            annotations.addProperty("readOnlyHint", readOnlyHints.getOrDefault(t.name(), readsOnly(t.name())));
            o.add("annotations", annotations);
            arr.add(o);
        }
        return arr;
    }

    public static JsonObject schema(String... required) {
        JsonObject s = Json.obj();
        s.addProperty("type", "object");
        s.add("properties", Json.obj());
        if (required.length > 0) {
            JsonArray req = Json.arr();
            for (String r : required) req.add(r);
            s.add("required", req);
        }
        s.addProperty("additionalProperties", false);
        return s;
    }

    public static JsonObject strProp(JsonObject schema, String name, String description) {
        JsonObject props = schema.getAsJsonObject("properties");
        JsonObject p = Json.obj();
        p.addProperty("type", "string");
        p.addProperty("description", description);
        props.add(name, p);
        return schema;
    }

    public static JsonObject intProp(JsonObject schema, String name, String description) {
        JsonObject props = schema.getAsJsonObject("properties");
        JsonObject p = Json.obj();
        p.addProperty("type", "integer");
        p.addProperty("description", description);
        props.add(name, p);
        return schema;
    }

    public static JsonObject boolProp(JsonObject schema, String name, String description) {
        JsonObject props = schema.getAsJsonObject("properties");
        JsonObject p = Json.obj();
        p.addProperty("type", "boolean");
        p.addProperty("description", description);
        props.add(name, p);
        return schema;
    }

    public static JsonObject arrProp(JsonObject schema, String name, String description) {
        JsonObject props = schema.getAsJsonObject("properties");
        JsonObject p = Json.obj();
        p.addProperty("type", "array");
        p.addProperty("description", description);
        props.add(name, p);
        return schema;
    }

    public static JsonObject objProp(JsonObject schema, String name, String description) {
        JsonObject props = schema.getAsJsonObject("properties");
        JsonObject p = Json.obj();
        p.addProperty("type", "object");
        p.addProperty("description", description);
        props.add(name, p);
        return schema;
    }
}
