// Adapted from AgentInMinecraft v0.5.0-rc.3 (MIT License, Copyright (c) 2026 TomUWU)
package dev.mineagent.bridge.client;

import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonNull;
import com.google.gson.JsonObject;
import dev.mineagent.bridge.GameBridge;
import dev.mineagent.bridge.Json;
import net.minecraft.client.Minecraft;
import net.minecraft.core.BlockPos;
import net.minecraft.core.registries.BuiltInRegistries;
import net.minecraft.world.phys.BlockHitResult;
import net.minecraft.world.phys.HitResult;

import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;

/** Physical-client implementation of {@link ClientApi}, including crosshair target and timed outlines. */
public final class ClientApiImpl implements ClientApi {
    public ClientApiImpl() {
        ClientHighlightRenderer.registerListeners();
    }

    private static Minecraft mc() {
        return Minecraft.getInstance();
    }

    @Override
    public boolean worldLoaded() {
        Minecraft client = mc();
        return client.level != null && client.player != null;
    }

    @Override
    public JsonObject clientInfo() {
        Minecraft client = mc();
        if (client.isSameThread()) {
            return readClientInfo(client);
        }
        CompletableFuture<JsonObject> future = new CompletableFuture<>();
        client.execute(() -> {
            try {
                future.complete(readClientInfo(client));
            } catch (Throwable t) {
                future.completeExceptionally(t);
            }
        });
        try {
            return future.get(3, TimeUnit.SECONDS);
        } catch (Exception e) {
            JsonObject fallback = Json.obj();
            fallback.addProperty("worldLoaded", worldLoaded());
            fallback.addProperty("error", e.toString());
            return fallback;
        }
    }

    @Override
    public JsonObject highlight(JsonObject args) {
        if (!GameBridge.running()) {
            throw new IllegalStateException("no singleplayer world loaded");
        }
        if (GameBridge.server().isPublished()) {
            throw new IllegalStateException("world is open to LAN; MineAgent highlight is disabled outside private singleplayer");
        }
        String action = Json.str(args, "action", "").trim().toLowerCase(Locale.ROOT);
        if (!"highlight".equals(action) && !"clear".equals(action)) {
            throw new IllegalArgumentException("action must be 'highlight' or 'clear'");
        }

        Minecraft client = mc();
        CompletableFuture<JsonObject> future = new CompletableFuture<>();
        Runnable task = () -> {
            try {
                if ("clear".equals(action)) {
                    future.complete(ClientHighlightRenderer.clearAll());
                    return;
                }
                String dim = Json.str(args, "dimension", "").trim();
                if (dim.isEmpty()) {
                    throw new IllegalArgumentException("dimension is required for highlight");
                }
                JsonElement posEl = args.get("positions");
                if (posEl == null || !posEl.isJsonArray() || posEl.getAsJsonArray().size() == 0) {
                    throw new IllegalArgumentException("positions must be a non-empty array");
                }
                JsonArray posArr = posEl.getAsJsonArray();
                if (posArr.size() > 64) {
                    throw new IllegalArgumentException("positions cannot exceed 64 blocks");
                }
                List<BlockPos> positions = new ArrayList<>(posArr.size());
                for (JsonElement el : posArr) {
                    if (!el.isJsonObject()) {
                        throw new IllegalArgumentException("each position must be an object with integer x, y, z");
                    }
                    JsonObject po = el.getAsJsonObject();
                    if (!po.has("x") || !po.has("y") || !po.has("z")) {
                        throw new IllegalArgumentException("each position must include x, y, and z");
                    }
                    positions.add(new BlockPos(Json.i(po, "x", 0), Json.i(po, "y", 0), Json.i(po, "z", 0)));
                }
                int durationSeconds = Json.i(args, "durationSeconds", 15);
                String label = Json.str(args, "label", null);
                String color = Json.str(args, "color", null);
                String expectedBlockId = Json.str(args, "expectedBlockId", null);
                future.complete(ClientHighlightRenderer.setHighlight(
                        dim, positions, durationSeconds, label, color, expectedBlockId));
            } catch (Throwable t) {
                future.completeExceptionally(t);
            }
        };

        if (client.isSameThread()) {
            task.run();
        } else {
            client.execute(task);
        }
        try {
            return future.get(5, TimeUnit.SECONDS);
        } catch (Exception e) {
            throw new IllegalStateException("highlight failed: " + e.getMessage(), e);
        }
    }

    @Override
    public void clearHighlights() {
        Minecraft client = mc();
        if (client.isSameThread()) {
            ClientHighlightRenderer.clearAll();
        } else {
            client.execute(ClientHighlightRenderer::clearAll);
        }
    }

    private static JsonObject readClientInfo(Minecraft client) {
        JsonObject o = Json.obj();
        o.addProperty("window", client.getWindow().getWidth() + "x" + client.getWindow().getHeight());
        o.addProperty("guiScale", client.options.guiScale().get());
        o.addProperty("worldLoaded", client.level != null && client.player != null);
        o.addProperty("screen", client.screen == null ? null : client.screen.getClass().getSimpleName());

        HitResult hit = client.hitResult;
        if (hit instanceof BlockHitResult bhr && bhr.getType() == HitResult.Type.BLOCK && client.level != null) {
            BlockPos pos = bhr.getBlockPos();
            String blockId = String.valueOf(BuiltInRegistries.BLOCK.getKey(client.level.getBlockState(pos).getBlock()));
            JsonObject lookingAt = Json.obj();
            lookingAt.addProperty("blockId", blockId);
            lookingAt.addProperty("x", pos.getX());
            lookingAt.addProperty("y", pos.getY());
            lookingAt.addProperty("z", pos.getZ());
            lookingAt.addProperty("face", bhr.getDirection().getName());
            lookingAt.addProperty("dimension", client.level.dimension().location().toString());
            o.add("lookingAt", lookingAt);
        } else {
            o.add("lookingAt", JsonNull.INSTANCE);
        }
        return o;
    }
}
