package dev.mineagent.bridge;

import com.google.gson.GsonBuilder;
import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonNull;
import com.google.gson.JsonObject;
import dev.mineagent.bridge.quests.QuestApi;
import dev.mineagent.bridge.util.Dist2;
import net.minecraft.server.MinecraftServer;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.world.level.storage.LevelResource;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.AtomicMoveNotSupportedException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.time.Instant;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.concurrent.TimeUnit;

/**
 * Tracks private singleplayer world session lifecycle, active play duration
 * (excluding singleplayer pause time), and FTB Quests completion diffs.
 *
 * Writes non-sensitive session event files atomically under
 * {@code ~/.mineagent/sessions/session-<worldSessionId>.json} (overridable via
 * system property {@code mineagent.sessionsDir} or env {@code MINEAGENT_SESSION_EVENTS_DIR}).
 * Never writes tokens, host/port connection config, raw chat transcripts, or inventory snapshots.
 */
public final class PlaySessionTracker {
    public static final String TIMING_POLICY = "exclude_singleplayer_pause";
    private static final long HEARTBEAT_INTERVAL_NS = TimeUnit.SECONDS.toNanos(30);

    private static final class QuestSnapshot {
        final String teamId;
        final String teamName;
        final int totalQuestCount;
        final Map<String, JsonObject> completedById;

        QuestSnapshot(String teamId, String teamName, int totalQuestCount, Map<String, JsonObject> completedById) {
            this.teamId = teamId;
            this.teamName = teamName;
            this.totalQuestCount = totalQuestCount;
            this.completedById = completedById;
        }
    }

    private static final class SessionState {
        final String sessionId;
        final String instancePath;
        final String saveFolder;
        final String savePath;
        final String displayName;
        final String mcVersion;
        final long startedWallMs;
        final long startedMonoNs;
        final int startTick;

        boolean openedToLan;
        int dataRevision = 1;
        int lastTick;
        long lastHeartbeatWallMs;
        long lastHeartbeatMonoNs;

        boolean pausedNow;
        long pauseStartMonoNs = -1L;
        long pausedAccumNs;

        String playerName;
        QuestSnapshot startQuestSnapshot;
        QuestSnapshot latestQuestSnapshot;

        SessionState(
                String sessionId,
                String instancePath,
                String saveFolder,
                String savePath,
                String displayName,
                String mcVersion,
                long nowWallMs,
                long nowMonoNs,
                int startTick,
                boolean openedToLan
        ) {
            this.sessionId = sessionId;
            this.instancePath = instancePath;
            this.saveFolder = saveFolder;
            this.savePath = savePath;
            this.displayName = displayName;
            this.mcVersion = mcVersion;
            this.startedWallMs = nowWallMs;
            this.startedMonoNs = nowMonoNs;
            this.startTick = startTick;
            this.lastTick = startTick;
            this.lastHeartbeatWallMs = nowWallMs;
            this.lastHeartbeatMonoNs = nowMonoNs;
            this.openedToLan = openedToLan;
        }

        long[] computeDurationsSeconds(long nowMonoNs) {
            long wallNs = Math.max(0L, nowMonoNs - startedMonoNs);
            long totalPausedNs = pausedAccumNs;
            if (pauseStartMonoNs >= 0L) {
                totalPausedNs += Math.max(0L, nowMonoNs - pauseStartMonoNs);
            }
            long wallSeconds = Math.max(0L, Math.round(wallNs / 1_000_000_000.0));
            long pausedSeconds = Math.min(wallSeconds, Math.max(0L, Math.round(totalPausedNs / 1_000_000_000.0)));
            long activeSeconds = Math.max(0L, wallSeconds - pausedSeconds);
            return new long[]{wallSeconds, activeSeconds, pausedSeconds};
        }
    }

    private static SessionState current;

    private PlaySessionTracker() {}

    public static Path sessionsDir() {
        String prop = System.getProperty("mineagent.sessionsDir");
        if (prop != null && !prop.isBlank()) {
            return Path.of(prop.trim());
        }
        String env = System.getenv("MINEAGENT_SESSION_EVENTS_DIR");
        if (env != null && !env.isBlank()) {
            return Path.of(env.trim());
        }
        return Path.of(System.getProperty("user.home"), ".mineagent", "sessions");
    }

    private static Path eventFile(String sessionId) {
        return sessionsDir().resolve("session-" + sessionId + ".json");
    }

    public static synchronized void onServerStarted(MinecraftServer server, String sessionId) {
        if (server == null || sessionId == null || sessionId.isBlank()) {
            current = null;
            return;
        }
        if (!server.isSingleplayer()) {
            current = null;
            return;
        }

        long nowWallMs = System.currentTimeMillis();
        long nowMonoNs = System.nanoTime();
        Path worldRoot = server.getWorldPath(LevelResource.ROOT).toAbsolutePath().normalize();
        String saveFolder = worldRoot.getFileName() == null ? "world" : worldRoot.getFileName().toString();
        String instancePath = Dist2.gameDir().toAbsolutePath().normalize().toString();
        boolean lan = server.isPublished() || server.getPlayerCount() > 1;

        SessionState state = new SessionState(
                sessionId,
                instancePath,
                saveFolder,
                worldRoot.toString(),
                saveFolder,
                server.getServerVersion(),
                nowWallMs,
                nowMonoNs,
                server.getTickCount(),
                lan
        );
        state.dataRevision = GameBridge.dataRevision();
        current = state;
        if (!lan) {
            writeEventQuietly(state, "active", nowWallMs, nowMonoNs, null);
        }
    }

    public static synchronized void onPlayerLoggedIn(ServerPlayer player) {
        SessionState state = current;
        if (state == null || state.openedToLan || player == null) return;
        MinecraftServer server = player.getServer();
        if (server != null && (server.isPublished() || server.getPlayerCount() > 1)) {
            markOpenedToLan(state);
            return;
        }
        state.playerName = player.getGameProfile().getName();
        QuestSnapshot snap = captureQuestSnapshot(state.playerName);
        if (snap != null) {
            if (state.startQuestSnapshot == null) {
                state.startQuestSnapshot = snap;
            }
            state.latestQuestSnapshot = snap;
        }
        long nowWallMs = System.currentTimeMillis();
        long nowMonoNs = System.nanoTime();
        state.lastHeartbeatWallMs = nowWallMs;
        state.lastHeartbeatMonoNs = nowMonoNs;
        writeEventQuietly(state, "active", nowWallMs, nowMonoNs, null);
    }

    public static synchronized void onPlayerLoggedOut(ServerPlayer player) {
        SessionState state = current;
        if (state == null || state.openedToLan || player == null) return;
        // Capture latest quest snapshot before player disconnects, but do NOT end the session here.
        String name = player.getGameProfile().getName();
        if (state.playerName == null || state.playerName.isBlank()) {
            state.playerName = name;
        }
        QuestSnapshot snap = captureQuestSnapshot(name);
        if (snap != null) {
            if (state.startQuestSnapshot == null) {
                state.startQuestSnapshot = snap;
            }
            state.latestQuestSnapshot = snap;
        }
        long nowWallMs = System.currentTimeMillis();
        long nowMonoNs = System.nanoTime();
        state.lastHeartbeatWallMs = nowWallMs;
        state.lastHeartbeatMonoNs = nowMonoNs;
        writeEventQuietly(state, "active", nowWallMs, nowMonoNs, null);
    }

    public static synchronized void onClientTick(boolean paused) {
        SessionState state = current;
        if (state == null || state.openedToLan) return;
        long nowMonoNs = System.nanoTime();
        if (paused && !state.pausedNow) {
            state.pausedNow = true;
            state.pauseStartMonoNs = nowMonoNs;
        } else if (!paused && state.pausedNow) {
            state.pausedNow = false;
            if (state.pauseStartMonoNs >= 0L) {
                state.pausedAccumNs += Math.max(0L, nowMonoNs - state.pauseStartMonoNs);
                state.pauseStartMonoNs = -1L;
            }
        }
    }

    public static synchronized void onServerTick(MinecraftServer server) {
        SessionState state = current;
        if (state == null || server == null) return;
        if (!state.openedToLan && (server.isPublished() || server.getPlayerCount() > 1)) {
            markOpenedToLan(state);
            return;
        }
        if (state.openedToLan) return;

        state.lastTick = server.getTickCount();
        long nowMonoNs = System.nanoTime();
        if (nowMonoNs - state.lastHeartbeatMonoNs >= HEARTBEAT_INTERVAL_NS) {
            long nowWallMs = System.currentTimeMillis();
            state.lastHeartbeatWallMs = nowWallMs;
            state.lastHeartbeatMonoNs = nowMonoNs;
            writeEventQuietly(state, "active", nowWallMs, nowMonoNs, null);
        }
    }

    public static synchronized void onDataRevisionChanged(int revision) {
        SessionState state = current;
        if (state == null) return;
        // Datapack /reload MUST NOT end the active play session.
        state.dataRevision = revision;
    }

    public static synchronized void onServerStopping(MinecraftServer server) {
        SessionState state = current;
        current = null;
        if (state == null) return;

        long nowWallMs = System.currentTimeMillis();
        long nowMonoNs = System.nanoTime();

        if (server != null) {
            if (server.isPublished() || server.getPlayerCount() > 1) {
                state.openedToLan = true;
            }
            state.lastTick = Math.max(state.lastTick, server.getTickCount());
            if (!state.openedToLan && !server.getPlayerList().getPlayers().isEmpty()) {
                ServerPlayer player = server.getPlayerList().getPlayers().get(0);
                state.playerName = player.getGameProfile().getName();
                QuestSnapshot snap = captureQuestSnapshot(state.playerName);
                if (snap != null) {
                    if (state.startQuestSnapshot == null) {
                        state.startQuestSnapshot = snap;
                    }
                    state.latestQuestSnapshot = snap;
                }
            }
        }

        state.lastHeartbeatWallMs = nowWallMs;
        state.lastHeartbeatMonoNs = nowMonoNs;
        writeEventQuietly(state, "ended_normal", nowWallMs, nowMonoNs, nowWallMs);
    }

    public static synchronized JsonObject liveSessionJson() {
        SessionState state = current;
        if (state == null || state.openedToLan) {
            return null;
        }
        long nowMonoNs = System.nanoTime();
        long[] durations = state.computeDurationsSeconds(nowMonoNs);
        JsonObject o = Json.obj();
        o.addProperty("startedAt", Instant.ofEpochMilli(state.startedWallMs).toString());
        o.addProperty("timingPolicy", TIMING_POLICY);
        o.addProperty("wallDurationSeconds", durations[0]);
        o.addProperty("activePlaySeconds", durations[1]);
        o.addProperty("pausedSeconds", durations[2]);
        o.addProperty("paused", state.pausedNow);
        o.addProperty("sessionsDir", sessionsDir().toAbsolutePath().normalize().toString());
        return o;
    }

    private static void markOpenedToLan(SessionState state) {
        state.openedToLan = true;
        if (state.pauseStartMonoNs >= 0L) {
            state.pausedAccumNs += Math.max(0L, System.nanoTime() - state.pauseStartMonoNs);
            state.pauseStartMonoNs = -1L;
        }
        state.pausedNow = false;
        long nowWallMs = System.currentTimeMillis();
        long nowMonoNs = System.nanoTime();
        state.lastHeartbeatWallMs = nowWallMs;
        state.lastHeartbeatMonoNs = nowMonoNs;
        writeEventQuietly(state, "active", nowWallMs, nowMonoNs, null);
    }

    private static QuestSnapshot captureQuestSnapshot(String playerName) {
        try {
            QuestApi api = QuestSupport.get();
            if (api == null || !api.available()) {
                return null;
            }
            JsonObject raw = api.completedSnapshot(playerName, "zh_cn");
            if (raw == null || !Json.b(raw, "available", false)) {
                return null;
            }
            Map<String, JsonObject> completed = new LinkedHashMap<>();
            if (raw.has("completed") && raw.get("completed").isJsonArray()) {
                for (JsonElement el : raw.getAsJsonArray("completed")) {
                    if (!el.isJsonObject()) continue;
                    JsonObject item = el.getAsJsonObject();
                    String id = Json.str(item, "id", "");
                    if (id.isEmpty()) continue;
                    JsonObject copy = Json.obj();
                    copy.addProperty("id", id);
                    copy.addProperty("title", Json.str(item, "title", id));
                    copy.addProperty("chapter", Json.str(item, "chapter", "General"));
                    completed.put(id, copy);
                }
            }
            return new QuestSnapshot(
                    Json.str(raw, "teamId", "unknown"),
                    Json.str(raw, "teamName", "unknown"),
                    Json.i(raw, "totalQuestCount", completed.size()),
                    completed
            );
        } catch (Throwable t) {
            MineAgentBridge.LOG.debug("[mineagent] quest snapshot unavailable for play session: {}", t.toString());
            return null;
        }
    }

    private static JsonObject buildQuestProgressJson(SessionState state) {
        JsonObject qp = Json.obj();
        QuestSnapshot end = state.latestQuestSnapshot;
        QuestSnapshot start = state.startQuestSnapshot;
        if (end == null) {
            qp.addProperty("available", false);
            qp.add("newlyCompleted", Json.arr());
            qp.add("reopened", Json.arr());
            qp.addProperty("note", QuestSupport.installed()
                    ? "FTB Quests snapshot unavailable during this session."
                    : "FTB Quests not installed.");
            return qp;
        }

        qp.addProperty("available", true);
        qp.addProperty("teamId", end.teamId);
        qp.addProperty("teamName", end.teamName);
        qp.addProperty("totalCompletedCount", end.completedById.size());
        qp.addProperty("totalQuestCount", end.totalQuestCount);

        JsonArray newlyCompleted = Json.arr();
        JsonArray reopened = Json.arr();
        if (start != null && start.teamId.equals(end.teamId)) {
            for (Map.Entry<String, JsonObject> entry : end.completedById.entrySet()) {
                if (!start.completedById.containsKey(entry.getKey())) {
                    newlyCompleted.add(entry.getValue().deepCopy());
                }
            }
            for (Map.Entry<String, JsonObject> entry : start.completedById.entrySet()) {
                if (!end.completedById.containsKey(entry.getKey())) {
                    reopened.add(entry.getValue().deepCopy());
                }
            }
        } else {
            qp.addProperty("note", "Baseline quest snapshot was not captured at session start.");
        }
        qp.add("newlyCompleted", newlyCompleted);
        qp.add("reopened", reopened);
        return qp;
    }

    private static void writeEventQuietly(
            SessionState state,
            String status,
            long heartbeatWallMs,
            long nowMonoNs,
            Long endedWallMs
    ) {
        try {
            long[] durations = state.computeDurationsSeconds(nowMonoNs);
            JsonObject payload = Json.obj();
            payload.addProperty("schemaVersion", 1);
            payload.addProperty("sessionId", state.sessionId);
            payload.addProperty("instancePath", state.instancePath);
            payload.addProperty("saveFolder", state.saveFolder);
            payload.addProperty("savePath", state.savePath);
            payload.addProperty("displayName", state.displayName);
            payload.addProperty("mcVersion", state.mcVersion);
            payload.addProperty("bridgeVersion", MineAgentBridge.VERSION);
            payload.addProperty("openedToLan", state.openedToLan);
            payload.addProperty("status", status);
            payload.addProperty("startedAt", Instant.ofEpochMilli(state.startedWallMs).toString());
            payload.addProperty("lastHeartbeatAt", Instant.ofEpochMilli(heartbeatWallMs).toString());
            if (endedWallMs != null) {
                payload.addProperty("endedAt", Instant.ofEpochMilli(endedWallMs).toString());
            } else {
                payload.add("endedAt", JsonNull.INSTANCE);
            }
            payload.addProperty("timingPolicy", TIMING_POLICY);
            payload.addProperty("wallDurationSeconds", durations[0]);
            payload.addProperty("activePlaySeconds", durations[1]);
            payload.addProperty("pausedSeconds", durations[2]);
            payload.addProperty("serverTicksElapsed", Math.max(0, state.lastTick - state.startTick));
            payload.addProperty("dataRevision", state.dataRevision);
            payload.add("questProgress", buildQuestProgressJson(state));

            Path target = eventFile(state.sessionId);
            Files.createDirectories(target.getParent());
            Path tmp = target.resolveSibling(target.getFileName().toString() + ".tmp");
            String json = new GsonBuilder().setPrettyPrinting().serializeNulls().create().toJson(payload) + "\n";
            Files.writeString(tmp, json, StandardCharsets.UTF_8);
            try {
                Files.move(tmp, target, StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE);
            } catch (AtomicMoveNotSupportedException e) {
                Files.move(tmp, target, StandardCopyOption.REPLACE_EXISTING);
            }
        } catch (IOException | RuntimeException t) {
            MineAgentBridge.LOG.warn("[mineagent] failed to write play session event for {}", state.sessionId, t);
        }
    }
}
