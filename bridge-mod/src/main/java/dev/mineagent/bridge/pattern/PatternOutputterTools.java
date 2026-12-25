package dev.mineagent.bridge.pattern;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import dev.mineagent.bridge.GameBridge;
import dev.mineagent.bridge.Json;
import dev.mineagent.bridge.McpResult;
import dev.mineagent.bridge.McpTool;
import dev.mineagent.bridge.StorageNetworkSupport;
import dev.mineagent.bridge.ToolRegistry;
import dev.mineagent.bridge.util.Dist2;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.UUID;
import net.minecraft.core.BlockPos;
import net.minecraft.core.registries.Registries;
import net.minecraft.resources.ResourceKey;
import net.minecraft.resources.ResourceLocation;
import net.minecraft.server.MinecraftServer;
import net.minecraft.server.level.ServerLevel;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.world.level.block.entity.BlockEntity;
import net.minecraft.world.level.chunk.LevelChunk;

public final class PatternOutputterTools {
    private static final int MAX_PREVIEWS = 32;

    private record PendingPreview(
            UUID playerId,
            UUID instanceId,
            String networkId,
            String worldSession,
            int dataRevision,
            JsonObject request,
            PatternPlan plan
    ) {}

    private static final Map<UUID, PendingPreview> PREVIEWS = new LinkedHashMap<>();

    private PatternOutputterTools() {}

    public static void registerAll(ToolRegistry registry) {
        if (!(StorageNetworkSupport.ae2Api() instanceof PatternPlan.Backend)) return;
        JsonObject schema = ToolRegistry.schema("action");
        ToolRegistry.strProp(schema, "action", "One of: list, status, preview, confirm, stop.");
        ToolRegistry.strProp(schema, "player", "Optional online player name.");
        ToolRegistry.strProp(schema, "worldSessionId", "Expected live world session ID.");
        ToolRegistry.intProp(schema, "dataRevision", "Expected live recipe data revision.");
        ToolRegistry.strProp(schema, "dimension", "Dimension ID of the Pattern Outputter.");
        ToolRegistry.intProp(schema, "x", "X coordinate of the Pattern Outputter.");
        ToolRegistry.intProp(schema, "y", "Y coordinate of the Pattern Outputter.");
        ToolRegistry.intProp(schema, "z", "Z coordinate of the Pattern Outputter.");
        ToolRegistry.strProp(schema, "networkId", "Target ME network ID.");
        ToolRegistry.strProp(schema, "instanceId", "Expected outputter instance UUID.");
        ToolRegistry.strProp(schema, "previewId", "Preview UUID returned by action=preview.");
        ToolRegistry.strProp(schema, "batchId", "Batch UUID for status lookup or stopping a specific batch.");
        ToolRegistry.intProp(schema, "radiusXZ", "Optional search radius in blocks for action=list (default 32, max 64).");
        ToolRegistry.arrProp(schema, "candidates", "Candidate pattern specs from analyze_gaps for action=preview.");
        ToolRegistry.arrProp(schema, "selectedRecipeIds", "Optional recipe IDs selected by the player.");
        ToolRegistry.boolProp(schema, "includePreviouslyEmitted", "Whether to re-emit patterns recorded as emitted but not yet in the ME network.");

        registry.add(new McpTool() {
            @Override
            public String name() {
                return "mc_pattern_outputter";
            }

            @Override
            public String description() {
                return "Discover, preview, confirm, inspect, or stop an ME Pattern Outputter strictly inside private singleplayer.";
            }

            @Override
            public JsonObject inputSchema() {
                return schema;
            }

            @Override
            public McpResult call(JsonObject args) {
                return handle(args);
            }
        }, false);
    }

    private static McpResult handle(JsonObject args) {
        return GameBridge.onServer(() -> {
            MinecraftServer server = GameBridge.server();
            if (!Dist2.isClient()
                    || server.isDedicatedServer()
                    || !server.isSingleplayer()
                    || server.isPublished()
                    || server.getPlayerCount() > 1) {
                throw new IllegalStateException("not singleplayer: pattern outputter requires private singleplayer");
            }
            String action = Json.str(args, "action", "").trim();
            String expectedWorld = Json.str(args, "worldSessionId", null);
            if (expectedWorld != null && !expectedWorld.equals(GameBridge.worldSessionId())) {
                throw new IllegalStateException("world session changed");
            }
            if (args.has("dataRevision") && Json.i(args, "dataRevision", -1) != GameBridge.dataRevision()) {
                throw new IllegalStateException("data revision mismatch");
            }
            ServerPlayer player = GameBridge.player(Json.str(args, "player", null));
            if (player.isSpectator()) throw new IllegalStateException("spectators cannot operate the outputter");
            JsonObject out = switch (action) {
                case "list" -> listNearby(player, args);
                case "status" -> status(server, player, args);
                case "preview" -> preview(server, player, args);
                case "confirm" -> confirm(server, player, args);
                case "stop" -> stop(server, player, args);
                default -> throw new IllegalArgumentException("unknown action: " + action);
            };
            return McpResult.text(Json.GSON_WITH_NULLS.toJson(out));
        }, 15000);
    }

    private static JsonObject listNearby(ServerPlayer player, JsonObject args) {
        int radius = Math.max(1, Math.min(64, Json.i(args, "radiusXZ", 32)));
        ServerLevel level = player.serverLevel();
        String dim = level.dimension().location().toString();
        BlockPos origin = player.blockPosition();
        JsonArray machines = new JsonArray();
        int minCx = (origin.getX() - radius) >> 4;
        int maxCx = (origin.getX() + radius) >> 4;
        int minCz = (origin.getZ() - radius) >> 4;
        int maxCz = (origin.getZ() + radius) >> 4;
        for (int cx = minCx; cx <= maxCx; cx++) {
            for (int cz = minCz; cz <= maxCz; cz++) {
                LevelChunk chunk = level.getChunkSource().getChunkNow(cx, cz);
                if (chunk == null) continue;
                for (BlockEntity be : chunk.getBlockEntities().values()) {
                    if (!(be instanceof PatternOutputterEntity machine)) continue;
                    BlockPos pos = be.getBlockPos();
                    if (Math.abs(pos.getX() - origin.getX()) > radius || Math.abs(pos.getZ() - origin.getZ()) > radius) continue;
                    JsonObject entry = machine.status();
                    entry.addProperty("dimension", dim);
                    entry.addProperty("x", pos.getX());
                    entry.addProperty("y", pos.getY());
                    entry.addProperty("z", pos.getZ());
                    machines.add(entry);
                }
            }
        }
        JsonObject res = Json.obj();
        res.add("machines", machines);
        return res;
    }

    private static JsonObject status(MinecraftServer server, ServerPlayer player, JsonObject args) {
        PatternOutputterEntity machine = requireMachine(server, player, args);
        JsonObject res = machine.status();
        BlockPos pos = machine.getBlockPos();
        res.addProperty("dimension", machine.getLevel().dimension().location().toString());
        res.addProperty("x", pos.getX());
        res.addProperty("y", pos.getY());
        res.addProperty("z", pos.getZ());
        String batchIdRaw = Json.str(args, "batchId", null);
        if (batchIdRaw != null && !batchIdRaw.isBlank()) {
            JsonObject receipt = machine.receipt(UUID.fromString(batchIdRaw.trim()), player.getUUID());
            if (receipt != null) res.add("receipt", receipt);
        }
        return res;
    }

    private static JsonObject preview(MinecraftServer server, ServerPlayer player, JsonObject args) {
        if (!(StorageNetworkSupport.ae2Api() instanceof PatternPlan.Backend backend)) {
            throw new IllegalStateException("AE2 pattern backend is unavailable");
        }
        PatternOutputterEntity machine = requireMachine(server, player, args);
        String networkId = Json.str(args, "networkId", null);
        if (networkId == null || networkId.isBlank()) {
            throw new IllegalArgumentException("networkId is required for preview");
        }
        PatternPlan plan = backend.plan(player, machine, args);
        UUID previewId = UUID.randomUUID();
        String dim = machine.getLevel().dimension().location().toString();
        BlockPos pos = machine.getBlockPos().immutable();
        PREVIEWS.put(previewId, new PendingPreview(player.getUUID(), machine.instanceId(),
                networkId.trim(), GameBridge.worldSessionId(), GameBridge.dataRevision(), args.deepCopy(), plan));
        while (PREVIEWS.size() > MAX_PREVIEWS) {
            PREVIEWS.remove(PREVIEWS.keySet().iterator().next());
        }
        JsonArray stepsJson = new JsonArray();
        for (PatternPlan.Step step : plan.steps()) {
            stepsJson.add(step.details());
        }
        JsonObject res = Json.obj();
        res.addProperty("previewId", previewId.toString());
        res.addProperty("instanceId", machine.instanceId().toString());
        res.addProperty("networkId", networkId.trim());
        res.addProperty("dimension", dim);
        res.addProperty("x", pos.getX());
        res.addProperty("y", pos.getY());
        res.addProperty("z", pos.getZ());
        res.addProperty("requiredBlankPatterns", plan.steps().size());
        res.addProperty("blankPatterns", machine.blankCount());
        res.addProperty("occupiedOutputSlots", machine.status().get("occupiedOutputSlots").getAsInt());
        res.add("toEmit", stepsJson);
        res.add("covered", plan.covered());
        res.add("skipped", plan.skipped());
        return res;
    }

    private static JsonObject confirm(MinecraftServer server, ServerPlayer player, JsonObject args) {
        String previewRaw = Json.str(args, "previewId", null);
        if (previewRaw == null || previewRaw.isBlank()) {
            throw new IllegalArgumentException("previewId is required for confirm");
        }
        UUID previewId = UUID.fromString(previewRaw.trim());
        if (Json.str(args, "instanceId", "").isBlank()) {
            throw new IllegalArgumentException("instanceId from the preview is required for confirm");
        }
        PatternOutputterEntity machine = requireMachine(server, player, args);
        JsonObject existing = machine.receipt(previewId, player.getUUID());
        if (existing != null) {
            JsonObject duplicate = Json.obj();
            duplicate.addProperty("duplicate", true);
            duplicate.add("batch", existing);
            return duplicate;
        }
        PendingPreview pending = PREVIEWS.get(previewId);
        if (pending == null || !pending.worldSession().equals(GameBridge.worldSessionId())
                || pending.dataRevision() != GameBridge.dataRevision()) {
            throw new IllegalStateException("preview expired or not found; run preview again");
        }
        if (!pending.playerId().equals(player.getUUID())) {
            throw new IllegalArgumentException("preview belongs to another player");
        }
        if (!machine.instanceId().equals(pending.instanceId())) {
            throw new IllegalStateException("outputter instance changed; run preview again");
        }
        if (!(StorageNetworkSupport.ae2Api() instanceof PatternPlan.Backend backend)) {
            throw new IllegalStateException("AE2 pattern backend is unavailable");
        }
        PatternPlan fresh = backend.plan(player, machine, pending.request());
        for (PatternPlan.Step step : fresh.steps()) {
            boolean approved = pending.plan().steps().stream().anyMatch(previous ->
                    previous.recipeId().equals(step.recipeId()) && previous.details().equals(step.details())
                            && backend.samePattern(previous.pattern(), step.pattern(), machine.getLevel()));
            if (!approved) {
                throw new IllegalStateException("pattern requirements changed since preview; run preview again");
            }
        }
        JsonObject batch = machine.start(previewId, player, pending.networkId(), fresh.steps());
        PREVIEWS.remove(previewId);
        JsonObject res = Json.obj();
        res.addProperty("duplicate", false);
        res.add("batch", batch);
        return res;
    }

    private static JsonObject stop(MinecraftServer server, ServerPlayer player, JsonObject args) {
        if (Json.str(args, "instanceId", "").isBlank() || Json.str(args, "batchId", "").isBlank()) {
            throw new IllegalArgumentException("instanceId and batchId are required for stop");
        }
        PatternOutputterEntity machine = requireMachine(server, player, args);
        String batchId = Json.str(args, "batchId", "");
        JsonObject current = machine.status().getAsJsonObject("batch");
        boolean stopped = current != null && batchId.equals(Json.str(current, "batchId", ""))
                && machine.stop(player.getUUID());
        JsonObject res = machine.status();
        res.addProperty("stopped", stopped);
        return res;
    }

    private static PatternOutputterEntity requireMachine(MinecraftServer server, ServerPlayer player, JsonObject args) {
        if (!args.has("x") || !args.has("y") || !args.has("z")) {
            throw new IllegalArgumentException("x, y, and z are required");
        }
        String dim = Json.str(args, "dimension", player.level().dimension().location().toString());
        ResourceLocation rl = ResourceLocation.tryParse(dim);
        if (rl == null) throw new IllegalArgumentException("invalid dimension: " + dim);
        ServerLevel level = server.getLevel(ResourceKey.create(Registries.DIMENSION, rl));
        if (level == null) throw new IllegalArgumentException("unknown dimension: " + dim);
        BlockPos pos = new BlockPos(args.get("x").getAsInt(), args.get("y").getAsInt(), args.get("z").getAsInt());
        LevelChunk chunk = level.getChunkSource().getChunkNow(pos.getX() >> 4, pos.getZ() >> 4);
        if (chunk == null) throw new IllegalStateException("chunk is not loaded at " + pos.toShortString());
        BlockEntity be = chunk.getBlockEntity(pos);
        if (!(be instanceof PatternOutputterEntity machine)) {
            throw new IllegalArgumentException("no pattern outputter at " + pos.toShortString());
        }
        String expectedInstance = Json.str(args, "instanceId", null);
        if (expectedInstance != null && !expectedInstance.isBlank()
                && !machine.instanceId().toString().equals(expectedInstance.trim())) {
            throw new IllegalStateException("outputter instanceId mismatch");
        }
        return machine;
    }
}
