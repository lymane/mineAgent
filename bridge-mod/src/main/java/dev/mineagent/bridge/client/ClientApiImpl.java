// Adapted from AgentInMinecraft v0.5.0-rc.3 (MIT License, Copyright (c) 2026 TomUWU)
package dev.mineagent.bridge.client;

import com.google.gson.JsonNull;
import com.google.gson.JsonObject;
import dev.mineagent.bridge.Json;
import net.minecraft.client.Minecraft;
import net.minecraft.core.BlockPos;
import net.minecraft.core.registries.BuiltInRegistries;
import net.minecraft.world.phys.BlockHitResult;
import net.minecraft.world.phys.HitResult;

import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;

/** Physical-client implementation of {@link ClientApi}, including crosshair target lookup. */
public final class ClientApiImpl implements ClientApi {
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
            o.add("lookingAt", lookingAt);
        } else {
            o.add("lookingAt", JsonNull.INSTANCE);
        }
        return o;
    }
}
