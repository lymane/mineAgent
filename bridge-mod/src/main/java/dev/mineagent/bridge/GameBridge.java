// Adapted from AgentInMinecraft v0.5.0-rc.3 (MIT License, Copyright (c) 2026 TomUWU)
package dev.mineagent.bridge;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import dev.mineagent.bridge.util.Dist2;
import net.minecraft.server.MinecraftServer;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.world.level.storage.LevelResource;

import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.function.Supplier;

/** Read-only facade over the live integrated Minecraft server. */
public final class GameBridge {
    private static volatile MinecraftServer server;
    private static volatile String worldSessionId;
    private static final AtomicInteger DATA_REVISION = new AtomicInteger(1);

    private GameBridge() {}

    public static void attach(MinecraftServer s) {
        server = s;
        worldSessionId = UUID.randomUUID().toString();
        DATA_REVISION.set(1);
    }

    public static void detach() {
        worldSessionId = null;
        DATA_REVISION.set(1);
        server = null;
    }

    public static int bumpDataRevision() {
        return DATA_REVISION.incrementAndGet();
    }

    public static int dataRevision() {
        return DATA_REVISION.get();
    }

    public static MinecraftServer server() {
        MinecraftServer s = server;
        if (s == null) throw new IllegalStateException("no server running (singleplayer world not loaded)");
        return s;
    }

    public static boolean running() {
        return server != null;
    }

    public static String worldSessionId() {
        return worldSessionId;
    }

    public static <T> T onServer(Supplier<T> task, long timeoutMs) {
        MinecraftServer s = server();
        if (s.isSameThread()) {
            return task.get();
        }
        CompletableFuture<T> future = new CompletableFuture<>();
        AtomicInteger phase = new AtomicInteger(); // 0=queued, 1=started, 2=cancelled
        long deadline = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(timeoutMs);
        s.execute(() -> {
            try {
                if (System.nanoTime() >= deadline) {
                    throw new IllegalStateException("server task expired before execution");
                }
                if (!phase.compareAndSet(0, 1)) return;
                if (server != s) {
                    throw new IllegalStateException("the world changed before the task could run");
                }
                future.complete(task.get());
            } catch (Throwable t) {
                future.completeExceptionally(t);
            }
        });
        try {
            return future.get(timeoutMs, TimeUnit.MILLISECONDS);
        } catch (TimeoutException e) {
            boolean cancelledBeforeStart = phase.compareAndSet(0, 2);
            if (cancelledBeforeStart) future.cancel(false);
            throw new IllegalStateException("server task timed out");
        } catch (InterruptedException e) {
            if (phase.compareAndSet(0, 2)) future.cancel(false);
            Thread.currentThread().interrupt();
            throw new IllegalStateException("interrupted while waiting for the server thread");
        } catch (ExecutionException e) {
            Throwable cause = e.getCause();
            if (cause instanceof RuntimeException re) throw re;
            throw new IllegalStateException(String.valueOf(cause), cause);
        }
    }

    public static ServerPlayer player(String name) {
        MinecraftServer s = server();
        var players = s.getPlayerList().getPlayers();
        if (players.isEmpty()) throw new IllegalStateException("no player is online");
        if (name == null || name.isBlank()) return players.get(0);
        for (ServerPlayer p : players) {
            if (p.getGameProfile().getName().equalsIgnoreCase(name)) return p;
        }
        throw new IllegalArgumentException("no such player online: " + name);
    }

    public static JsonObject snapshot() {
        MinecraftServer s = server;
        if (s == null) {
            JsonObject offline = Json.obj();
            offline.addProperty("dist", Dist2.string());
            offline.addProperty("running", false);
            return offline;
        }
        if (!s.isSameThread()) {
            try {
                return onServer(GameBridge::snapshotNow, 5000);
            } catch (RuntimeException e) {
                JsonObject failed = Json.obj();
                failed.addProperty("dist", Dist2.string());
                failed.addProperty("running", true);
                failed.addProperty("error", e.toString());
                return failed;
            }
        }
        return snapshotNow();
    }

    private static JsonObject snapshotNow() {
        MinecraftServer s = server();
        JsonObject o = Json.obj();
        o.addProperty("dist", Dist2.string());
        o.addProperty("running", true);
        o.addProperty("version", s.getServerVersion());
        o.addProperty("tick", s.getTickCount());
        o.addProperty("playerCount", s.getPlayerCount());
        o.addProperty("openToLan", s.isPublished());
        o.addProperty("dataRevision", DATA_REVISION.get());
        o.addProperty("world", String.valueOf(s.overworld().dimension().location()));
        o.addProperty("worldSessionId", worldSessionId);
        o.addProperty("saveFolder", s.getWorldPath(LevelResource.ROOT).normalize().getFileName().toString());
        JsonObject liveSession = PlaySessionTracker.liveSessionJson();
        if (liveSession != null) {
            o.add("session", liveSession);
        }
        JsonArray players = Json.arr();
        for (ServerPlayer p : s.getPlayerList().getPlayers()) {
            JsonObject po = Json.obj();
            po.addProperty("name", p.getGameProfile().getName());
            po.addProperty("uuid", p.getUUID().toString());
            po.addProperty("dim", p.level().dimension().location().toString());
            po.addProperty("x", round(p.getX()));
            po.addProperty("y", round(p.getY()));
            po.addProperty("z", round(p.getZ()));
            po.addProperty("health", round(p.getHealth()));
            po.addProperty("food", p.getFoodData().getFoodLevel());
            po.addProperty("gameMode", p.gameMode.getGameModeForPlayer().getName());
            players.add(po);
        }
        o.add("players", players);
        return o;
    }

    static double round(double v) {
        return Math.round(v * 100.0) / 100.0;
    }
}
