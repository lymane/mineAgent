// Adapted from AgentInMinecraft v0.5.0-rc.3 (MIT License, Copyright (c) 2026 TomUWU)
package dev.mineagent.bridge;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;

/** Publishes {@code ~/.mineagent/active.json} while a singleplayer world is loaded. */
public final class BridgeDiscovery {
    private BridgeDiscovery() {}

    private static Path pointer() {
        return Path.of(System.getProperty("user.home"), ".mineagent", "active.json");
    }

    public static void publish() {
        try {
            Path target = pointer();
            Files.createDirectories(target.getParent());
            String json = "{\n"
                    + "  \"configPath\": " + quote(BridgeConfig.path()) + ",\n"
                    + "  \"sessionsDir\": " + quote(PlaySessionTracker.sessionsDir().toAbsolutePath().normalize().toString()) + ",\n"
                    + "  \"port\": " + MineAgentBridge.port() + ",\n"
                    + "  \"version\": " + quote(MineAgentBridge.VERSION) + ",\n"
                    + "  \"updatedAt\": " + System.currentTimeMillis() + "\n"
                    + "}\n";
            Files.writeString(target, json, StandardCharsets.UTF_8);
            MineAgentBridge.LOG.info("[mineagent] advertised bridge at {}", target);
        } catch (java.io.IOException | RuntimeException t) {
            MineAgentBridge.LOG.warn("[mineagent] could not write discovery pointer", t);
        }
    }

    public static void withdraw() {
        try {
            Files.deleteIfExists(pointer());
            MineAgentBridge.LOG.info("[mineagent] withdrew discovery pointer");
        } catch (java.io.IOException | RuntimeException t) {
            MineAgentBridge.LOG.warn("[mineagent] could not remove discovery pointer", t);
        }
    }

    private static String quote(String value) {
        if (value == null) return "null";
        return '"' + value.replace("\\", "\\\\").replace("\"", "\\\"") + '"';
    }
}
