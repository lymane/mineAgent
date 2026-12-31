package dev.mineagent.bridge;

import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonNull;
import com.google.gson.JsonObject;
import com.google.gson.JsonPrimitive;
import dev.mineagent.bridge.multiblock.BlockBox;
import dev.mineagent.bridge.multiblock.BlockCoord;
import dev.mineagent.bridge.multiblock.ControllerObservation;
import dev.mineagent.bridge.multiblock.ControllerObservation.ControllerGroup;
import dev.mineagent.bridge.multiblock.DiagnosisResult;
import dev.mineagent.bridge.multiblock.MaterialRequirement;
import dev.mineagent.bridge.multiblock.RemovableBlock;
import dev.mineagent.bridge.multiblock.StructureIssue;
import dev.mineagent.bridge.multiblock.UnreadableRange;
import dev.mineagent.bridge.multiblock.ValidationCoordinator;
import dev.mineagent.bridge.multiblock.ValidationCoordinator.ErrorCode;
import dev.mineagent.bridge.multiblock.ValidationCoordinator.ValidationException;
import dev.mineagent.bridge.multiblock.ValidationCoordinator.ValidationRequest;
import dev.mineagent.bridge.multiblock.ValidationCoordinator.ValidationResponse;

import java.math.BigDecimal;
import java.util.Locale;
import java.util.Set;

/** Registers the read-only {@code world_validate_multiblock} MCP tool on Bridge. */
public final class MultiblockValidationTools {
    public static final String TOOL_NAME = "world_validate_multiblock";
    private static final Set<String> TARGET_KEYS = Set.of("type", "from", "to");

    private MultiblockValidationTools() {}

    public static void registerAll(ToolRegistry registry) {
        JsonObject schema = ToolRegistry.schema("machine", "dimension", "target");
        ToolRegistry.strProp(schema, "machine",
                "Registered multiblock machine ID (phase one supports 'create:fluid_tank' [3,4,3]).");
        ToolRegistry.strProp(schema, "dimension",
                "Target dimension ID (must match the player's current dimension, e.g. 'minecraft:overworld').");
        ToolRegistry.objProp(schema, "target",
                "Selection target: {\"type\":\"bounds\",\"from\":[x,y,z],\"to\":[x,y,z]} (inclusive, reversible).");
        ToolRegistry.strProp(schema, "player",
                "Optional online player name; defaults to the first online player.");
        ToolRegistry.strProp(schema, "sessionId",
                "Optional expected world session ID to reject stale requests with SESSION_EXPIRED.");
        ToolRegistry.intProp(schema, "timeoutMs",
                "Optional capture timeout in milliseconds (range 100..15000, default 5000).");

        registry.add(new McpTool() {
            @Override
            public String name() {
                return TOOL_NAME;
            }

            @Override
            public String description() {
                return "Read-only multiblock structure validation over explicit inclusive bounds in the current "
                        + "private singleplayer dimension. Returns diagnosis summary, issues, materials, controller "
                        + "formation evidence, and preview capability without exposing private per-cell snapshot data.";
            }

            @Override
            public JsonObject inputSchema() {
                return schema;
            }

            @Override
            public McpResult call(JsonObject args) {
                try {
                    ValidationRequest request = parseRequest(args);
                    ValidationResponse response = MultiblockDiagnosisManager.validate(request);
                    return McpResult.text(Json.GSON_WITH_NULLS.toJson(toJson(response)));
                } catch (ValidationException ex) {
                    return McpResult.error("[" + ex.code().name() + "] " + ex.getMessage());
                } catch (IllegalArgumentException ex) {
                    return McpResult.error("[INVALID_ARGUMENT] " + ex.getMessage());
                }
            }
        }, true);
    }

    static ValidationRequest parseRequest(JsonObject args) {
        if (args == null) {
            throw new ValidationException(ErrorCode.INVALID_ARGUMENT, "arguments must be an object");
        }
        String machine = requireString(args, "machine");
        String dimension = requireString(args, "dimension");

        JsonElement targetEl = args.get("target");
        if (targetEl == null || !targetEl.isJsonObject()) {
            throw new ValidationException(ErrorCode.INVALID_ARGUMENT, "target must be an object");
        }
        JsonObject target = targetEl.getAsJsonObject();
        for (String key : target.keySet()) {
            if (!TARGET_KEYS.contains(key)) {
                throw new ValidationException(
                        ErrorCode.INVALID_ARGUMENT, "unexpected property target." + key);
            }
        }
        String type = requireString(target, "type");
        if (!"bounds".equals(type)) {
            throw new ValidationException(
                    ErrorCode.INVALID_ARGUMENT, "target.type must be 'bounds', got '" + type + "'");
        }
        BlockCoord from = parseCoord(target, "from");
        BlockCoord to = parseCoord(target, "to");

        String player = optionalString(args, "player");
        String sessionId = optionalString(args, "sessionId");
        long timeoutMs = optionalTimeout(args);

        return new ValidationRequest(machine, dimension, from, to, player, sessionId, timeoutMs);
    }

    static JsonObject toJson(ValidationResponse resp) {
        DiagnosisResult d = resp.diagnosis();
        JsonObject o = Json.obj();
        o.addProperty("worldId", resp.worldId());
        o.addProperty("sessionId", resp.sessionId());
        o.addProperty("dataRevision", resp.dataRevision());
        o.addProperty("sampledAt", resp.sampledAt());
        o.addProperty("diagnosisId", d.diagnosisId());
        o.addProperty("snapshotId", d.snapshotId());
        o.addProperty("machine", d.machine());
        o.addProperty("dimension", d.dimension());
        o.add("origin", coordArray(d.origin()));
        o.add("size", coordArray(d.size()));
        o.addProperty("structureStatus", d.structureStatus().name().toLowerCase(Locale.ROOT));
        o.addProperty("formationStatus", d.formationStatus().name().toLowerCase(Locale.ROOT));
        addNullableStr(o, "formationReason", d.formationReason());
        o.addProperty("isTargetFormed", d.isTargetFormed());
        o.addProperty("checkedBlocks", d.checkedBlocks());
        o.addProperty("unreadableBlocks", d.unreadableBlocks());

        JsonArray rangesArr = Json.arr();
        for (UnreadableRange range : d.unreadableRanges()) {
            JsonObject ro = Json.obj();
            ro.add("from", coordArray(range.fromWorld()));
            ro.add("to", coordArray(range.toWorld()));
            ro.addProperty("blockCount", range.blockCount());
            ro.addProperty("reason", range.reason());
            rangesArr.add(ro);
        }
        o.add("unreadableRanges", rangesArr);

        o.addProperty("issueCount", d.issueCount());
        JsonArray issuesArr = Json.arr();
        for (StructureIssue issue : d.issues()) {
            JsonObject io = Json.obj();
            io.addProperty("id", issue.id());
            io.addProperty("type", issue.type().name().toLowerCase(Locale.ROOT));
            io.add("localPos", coordArray(issue.localPos()));
            io.add("worldPos", coordArray(issue.worldPos()));
            io.addProperty("layer", issue.layer());
            addNullableStr(io, "actual", issue.actual());
            JsonArray expArr = Json.arr();
            for (String exp : issue.expected()) {
                expArr.add(exp);
            }
            io.add("expected", expArr);
            io.addProperty("message", issue.message());
            issuesArr.add(io);
        }
        o.add("issues", issuesArr);

        JsonArray materialsArr = Json.arr();
        for (MaterialRequirement mat : d.materials()) {
            JsonObject mo = Json.obj();
            mo.addProperty("id", mat.id());
            mo.addProperty("count", mat.count());
            materialsArr.add(mo);
        }
        o.add("materials", materialsArr);

        JsonArray removalsArr = Json.arr();
        for (RemovableBlock rem : d.removals()) {
            JsonObject rmo = Json.obj();
            rmo.addProperty("id", rem.id());
            rmo.addProperty("count", rem.count());
            removalsArr.add(rmo);
        }
        o.add("removals", removalsArr);

        o.add("controllerEvidence", controllerJson(d.controllerEvidence()));
        o.addProperty("ponderAvailable", resp.ponderAvailable());
        o.addProperty("canPreview", resp.canPreview());
        addNullableStr(o, "previewBlockedReason", resp.previewBlockedReason());
        addNullableStr(o, "ponderUnavailableReason", resp.ponderUnavailableReason());
        return o;
    }

    private static JsonObject controllerJson(ControllerObservation obs) {
        JsonObject o = Json.obj();
        o.addProperty("status", obs.status().name().toLowerCase(Locale.ROOT));
        addNullableStr(o, "source", obs.source());
        addNullableStr(o, "unavailableReason", obs.unavailableReason());
        JsonArray groupsArr = Json.arr();
        for (ControllerGroup g : obs.groups()) {
            JsonObject go = Json.obj();
            if (g.controllerPos() != null) {
                go.add("controllerPos", coordArray(g.controllerPos()));
            } else {
                go.add("controllerPos", JsonNull.INSTANCE);
            }
            go.addProperty("width", g.width());
            go.addProperty("height", g.height());
            addNullableStr(go, "mainAxis", g.mainAxis() != null ? g.mainAxis().name().toLowerCase(Locale.ROOT) : null);
            if (g.actualBounds() != null) {
                go.add("actualBounds", boxJson(g.actualBounds()));
            } else {
                go.add("actualBounds", JsonNull.INSTANCE);
            }
            go.addProperty("memberCount", g.memberCount());
            go.addProperty("controllerInSelection", g.controllerInSelection());
            go.addProperty("ready", g.ready());
            addNullableStr(go, "note", g.note());
            groupsArr.add(go);
        }
        o.add("groups", groupsArr);
        return o;
    }

    private static JsonObject boxJson(BlockBox box) {
        JsonObject o = Json.obj();
        o.add("origin", coordArray(box.origin()));
        o.add("max", coordArray(box.max()));
        o.add("size", coordArray(box.size()));
        return o;
    }

    private static JsonArray coordArray(BlockCoord coord) {
        JsonArray arr = Json.arr();
        arr.add(coord.x());
        arr.add(coord.y());
        arr.add(coord.z());
        return arr;
    }

    private static BlockCoord parseCoord(JsonObject obj, String field) {
        JsonElement el = obj.get(field);
        if (el == null || !el.isJsonArray()) {
            throw new ValidationException(
                    ErrorCode.INVALID_ARGUMENT, "target." + field + " must be an integer [x,y,z] array");
        }
        JsonArray arr = el.getAsJsonArray();
        if (arr.size() != 3) {
            throw new ValidationException(
                    ErrorCode.INVALID_ARGUMENT, "target." + field + " must have exactly 3 integers");
        }
        int x = parseExactInt(arr.get(0), "target." + field + "[0]");
        int y = parseExactInt(arr.get(1), "target." + field + "[1]");
        int z = parseExactInt(arr.get(2), "target." + field + "[2]");
        return new BlockCoord(x, y, z);
    }

    private static int parseExactInt(JsonElement el, String label) {
        if (el == null || !el.isJsonPrimitive()) {
            throw new ValidationException(ErrorCode.INVALID_ARGUMENT, label + " must be an exact integer");
        }
        JsonPrimitive prim = el.getAsJsonPrimitive();
        if (!prim.isNumber()) {
            throw new ValidationException(ErrorCode.INVALID_ARGUMENT, label + " must be an exact integer");
        }
        try {
            BigDecimal bd = prim.getAsBigDecimal();
            return bd.intValueExact();
        } catch (ArithmeticException | NumberFormatException ex) {
            throw new ValidationException(
                    ErrorCode.INVALID_ARGUMENT, label + " must be an exact 32-bit integer");
        }
    }

    private static String requireString(JsonObject obj, String field) {
        JsonElement el = obj.get(field);
        if (el == null || !el.isJsonPrimitive() || !el.getAsJsonPrimitive().isString()) {
            throw new ValidationException(ErrorCode.INVALID_ARGUMENT, field + " must be a non-blank string");
        }
        String value = el.getAsString();
        if (value == null || value.isBlank()) {
            throw new ValidationException(ErrorCode.INVALID_ARGUMENT, field + " must be a non-blank string");
        }
        return value.trim();
    }

    private static String optionalString(JsonObject obj, String field) {
        JsonElement el = obj.get(field);
        if (el == null || el.isJsonNull()) {
            return null;
        }
        if (!el.isJsonPrimitive() || !el.getAsJsonPrimitive().isString()) {
            throw new ValidationException(ErrorCode.INVALID_ARGUMENT, field + " must be a string");
        }
        String value = el.getAsString();
        return (value == null || value.isBlank()) ? null : value.trim();
    }

    private static long optionalTimeout(JsonObject obj) {
        JsonElement el = obj.get("timeoutMs");
        if (el == null || el.isJsonNull()) {
            return ValidationCoordinator.DEFAULT_TIMEOUT_MS;
        }
        return parseExactInt(el, "timeoutMs");
    }

    private static void addNullableStr(JsonObject obj, String key, String value) {
        if (value == null) {
            obj.add(key, JsonNull.INSTANCE);
        } else {
            obj.addProperty(key, value);
        }
    }
}
