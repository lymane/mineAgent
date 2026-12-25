// Adapted from AgentInMinecraft v0.5.0-rc.3 (MIT License, Copyright (c) 2026 TomUWU)
package dev.mineagent.bridge;

import com.google.gson.GsonBuilder;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.SecureRandom;

/** On-disk configuration at {@code config/mineagent.json}. */
public final class BridgeConfig {
    public boolean enabled = true;
    public String host = "127.0.0.1";
    public int port = 38122;
    public String token = "";
    /** Allow optional client-side JEI bookmark updates (never modifies world save state). */
    public boolean allowJeiBookmarks = true;
    /** Allow two-tier command execution strictly inside private singleplayer worlds. */
    public boolean allowCommands = true;

    private static volatile BridgeConfig instance = new BridgeConfig();
    private static Path file;

    private BridgeConfig() {}

    public static BridgeConfig get() {
        return instance;
    }

    public static String path() {
        return file == null ? "" : file.toAbsolutePath().toString();
    }

    public static synchronized void load(Path configDir) {
        file = configDir.resolve("mineagent.json");
        BridgeConfig cfg = new BridgeConfig();
        JsonObject existing = readExisting();
        boolean dirty = existing.size() == 0;

        cfg.enabled = Json.b(existing, "enabled", cfg.enabled);
        cfg.host = Json.str(existing, "host", cfg.host);
        cfg.port = Json.i(existing, "port", cfg.port);
        cfg.token = Json.str(existing, "token", cfg.token);
        cfg.allowJeiBookmarks = Json.b(existing, "allowJeiBookmarks", cfg.allowJeiBookmarks);
        cfg.allowCommands = Json.b(existing, "allowCommands", cfg.allowCommands);

        if (cfg.token == null || cfg.token.isBlank()) {
            cfg.token = newToken();
            dirty = true;
        }
        if (cfg.host == null || cfg.host.isBlank()) {
            cfg.host = "127.0.0.1";
            dirty = true;
        }
        if (cfg.port <= 0 || cfg.port > 65535) {
            cfg.port = 38122;
            dirty = true;
        }
        if (!existing.has("enabled") || !existing.has("host") || !existing.has("port")
                || !existing.has("allowJeiBookmarks") || !existing.has("allowCommands")) {
            dirty = true;
        }

        instance = cfg;
        if (dirty) write(toJson(cfg));
    }

    public static synchronized boolean reload() {
        if (file == null) return false;
        if (!Files.isRegularFile(file)) {
            write(toJson(instance));
            return true;
        }
        try {
            JsonObject existing = JsonParser.parseString(Files.readString(file, StandardCharsets.UTF_8)).getAsJsonObject();
            BridgeConfig cfg = new BridgeConfig();
            cfg.enabled = Json.b(existing, "enabled", true);
            cfg.host = Json.str(existing, "host", "127.0.0.1");
            cfg.port = Json.i(existing, "port", 38122);
            cfg.token = Json.str(existing, "token", instance.token);
            cfg.allowJeiBookmarks = Json.b(existing, "allowJeiBookmarks", true);
            cfg.allowCommands = Json.b(existing, "allowCommands", true);
            if (cfg.token == null || cfg.token.isBlank()) {
                cfg.token = newToken();
            }
            if (cfg.port <= 0 || cfg.port > 65535) {
                MineAgentBridge.LOG.warn("[mineagent] invalid port {} in config; keeping previous config", cfg.port);
                return false;
            }
            instance = cfg;
            return true;
        } catch (Exception e) {
            MineAgentBridge.LOG.warn("[mineagent] could not reload config; keeping previous config", e);
            return false;
        }
    }

    private static JsonObject readExisting() {
        if (file != null && Files.isRegularFile(file)) {
            try {
                return JsonParser.parseString(Files.readString(file, StandardCharsets.UTF_8)).getAsJsonObject();
            } catch (Exception e) {
                MineAgentBridge.LOG.warn("[mineagent] existing config is unreadable, rewriting it", e);
            }
        }
        return new JsonObject();
    }

    private static JsonObject toJson(BridgeConfig c) {
        JsonObject o = new JsonObject();
        o.addProperty("enabled", c.enabled);
        o.addProperty("host", c.host);
        o.addProperty("port", c.port);
        o.addProperty("token", c.token);
        o.addProperty("allowJeiBookmarks", c.allowJeiBookmarks);
        o.addProperty("allowCommands", c.allowCommands);
        return o;
    }

    private static void write(JsonObject o) {
        try {
            if (file.getParent() != null) Files.createDirectories(file.getParent());
            Files.writeString(file, new GsonBuilder().setPrettyPrinting().create().toJson(o), StandardCharsets.UTF_8);
        } catch (Exception e) {
            MineAgentBridge.LOG.warn("[mineagent] could not write config file", e);
        }
    }

    private static String newToken() {
        byte[] raw = new byte[24];
        new SecureRandom().nextBytes(raw);
        StringBuilder sb = new StringBuilder(raw.length * 2);
        for (byte b : raw) {
            sb.append(Character.forDigit((b >> 4) & 0xF, 16)).append(Character.forDigit(b & 0xF, 16));
        }
        return sb.toString();
    }
}
