// Adapted from AgentInMinecraft v0.5.0-rc.3 (MIT License, Copyright (c) 2026 TomUWU)
package dev.mineagent.bridge.client;

import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonNull;
import com.google.gson.JsonObject;
import dev.mineagent.bridge.GameBridge;
import dev.mineagent.bridge.Json;
import dev.mineagent.bridge.PlaySessionTracker;
import net.minecraft.client.Minecraft;
import net.minecraft.core.BlockPos;
import net.minecraft.core.registries.BuiltInRegistries;
import net.minecraft.server.MinecraftServer;
import net.minecraft.server.level.ServerLevel;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.world.phys.BlockHitResult;
import net.minecraft.world.phys.HitResult;
import net.neoforged.neoforge.client.event.ClientTickEvent;
import net.neoforged.neoforge.common.NeoForge;

import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicBoolean;

/** Physical-client implementation of {@link ClientApi}, including crosshair target and timed outlines. */
public final class ClientApiImpl implements ClientApi {
    private static final AtomicBoolean TICK_LISTENER_REGISTERED = new AtomicBoolean(false);

    public ClientApiImpl() {
        ClientHighlightRenderer.registerListeners();
        if (TICK_LISTENER_REGISTERED.compareAndSet(false, true)) {
            NeoForge.EVENT_BUS.addListener(ClientTickEvent.Post.class, event -> {
                Minecraft client = mc();
                PlaySessionTracker.onClientTick(client.isPaused());
            });
        }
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
        String action = Json.str(args, "action", "").trim().toLowerCase(Locale.ROOT);
        if (!"highlight".equals(action) && !"clear".equals(action)) {
            throw new IllegalArgumentException("action must be 'highlight' or 'clear'");
        }

        final String dim;
        final List<BlockPos> positions;
        final int durationSeconds;
        final String label;
        final String color;
        final String expectedBlockId;
        final boolean seeThrough;
        final String playerName = Json.str(args, "player", null);

        if ("highlight".equals(action)) {
            dim = Json.str(args, "dimension", "").trim();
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
            positions = new ArrayList<>(posArr.size());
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
            durationSeconds = Json.i(args, "durationSeconds", 15);
            label = Json.str(args, "label", null);
            color = Json.str(args, "color", null);
            expectedBlockId = Json.str(args, "expectedBlockId", null);
            seeThrough = Json.b(args, "seeThrough", true);
        } else {
            dim = null;
            positions = List.of();
            durationSeconds = 0;
            label = null;
            color = null;
            expectedBlockId = null;
            seeThrough = true;
        }

        try {
            return GameBridge.onServer(() -> {
                MinecraftServer server = GameBridge.server();
                if (!server.isSingleplayer() || server.isPublished()) {
                    throw new IllegalStateException(
                            "world is open to LAN; MineAgent highlight is disabled outside private singleplayer");
                }
                Minecraft client = mc();
                if (client.level == null || client.player == null
                        || server.getPlayerList().getPlayers().isEmpty()) {
                    return ClientHighlightRenderer.worldNotLoaded(action);
                }
                if ("clear".equals(action)) {
                    return ClientHighlightRenderer.clearAll();
                }
                ServerPlayer player = GameBridge.player(playerName);
                ServerLevel level = player.serverLevel();
                return ClientHighlightRenderer.applyValidatedHighlight(
                        level, dim, positions, durationSeconds, label, color, expectedBlockId, seeThrough);
            }, 10000);
        } catch (IllegalArgumentException e) {
            throw e;
        } catch (Exception e) {
            Throwable cause = unwrapCause(e);
            if (cause instanceof IllegalArgumentException iae) {
                String msg = iae.getMessage();
                if (msg != null && !msg.isBlank()) {
                    throw iae;
                }
                throw new IllegalArgumentException("invalid highlight arguments", iae);
            }
            if (cause instanceof TimeoutException) {
                throw new IllegalStateException("highlight timed out waiting for Minecraft thread", cause);
            }
            String msg = cause.getMessage();
            if (msg != null && !msg.isBlank()) {
                if (cause instanceof IllegalStateException ise) {
                    throw ise;
                }
                throw new IllegalStateException("highlight failed: " + msg, cause);
            }
            throw new IllegalStateException("highlight failed: " + cause.getClass().getSimpleName(), cause);
        }
    }

    private static Throwable unwrapCause(Throwable t) {
        Throwable cur = t;
        while (cur instanceof ExecutionException && cur.getCause() != null) {
            cur = cur.getCause();
        }
        return cur;
    }

    @Override
    public void clearHighlights() {
        ClientHighlightRenderer.clearAll();
    }

    private static JsonObject readClientInfo(Minecraft client) {
        JsonObject o = Json.obj();
        o.addProperty("window", client.getWindow().getWidth() + "x" + client.getWindow().getHeight());
        o.addProperty("guiScale", client.options.guiScale().get());
        o.addProperty("worldLoaded", client.level != null && client.player != null);
        o.addProperty("paused", client.isPaused());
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
