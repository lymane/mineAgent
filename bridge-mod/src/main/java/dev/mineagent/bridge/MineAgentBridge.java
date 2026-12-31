// Adapted from AgentInMinecraft v0.5.0-rc.3 (MIT License, Copyright (c) 2026 TomUWU)
package dev.mineagent.bridge;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

import java.io.IOException;
import java.util.Locale;
import java.util.concurrent.atomic.AtomicLong;

/** Static facade owning the loopback HTTP server and MCP endpoint. */
public final class MineAgentBridge {
    public static final String MOD_ID = "mineagent";
    public static final String VERSION = "0.6.0";
    public static final Logger LOG = LoggerFactory.getLogger("mineagent");

    public static final ToolRegistry TOOLS = new ToolRegistry();
    private static final AtomicLong GENERATION = new AtomicLong(0);

    private static HttpCore http;
    private static volatile boolean toolsRegistered;

    private MineAgentBridge() {}

    public static String sessionEpoch() {
        String ws = GameBridge.worldSessionId();
        return GENERATION.get() + ":" + (ws == null ? "menu" : ws);
    }

    public static synchronized void ensureTools() {
        if (!toolsRegistered) {
            ReadOnlyTools.registerAll(TOOLS);
            CommandTools.registerAll(TOOLS);
            PrivateQuestTools.registerAll(TOOLS);
            MultiblockValidationTools.registerAll(TOOLS);
            dev.mineagent.bridge.pattern.PatternOutputterTools.registerAll(TOOLS);
            toolsRegistered = true;
        }
    }

    public static synchronized void startHttp() {
        if (http != null) return;
        BridgeConfig cfg = BridgeConfig.get();
        if (!cfg.enabled) {
            LOG.info("[mineagent] disabled by config; not starting HTTP bridge");
            return;
        }
        ensureTools();
        try {
            HttpCore core = new HttpCore(cfg.host, cfg.port);
            McpServer mcp = new McpServer(TOOLS);

            core.route("GET", "/health", (req, res) -> res.json(200, health()));

            core.route("POST", "/mcp", (req, res) -> {
                if (!authorize(req, res)) return;
                mcp.handlePost(req, res);
            });
            core.route("GET", "/mcp", (req, res) -> {
                if (!authorize(req, res)) return;
                res.header("Allow", "POST, DELETE").text(405, "standalone SSE stream not offered; POST JSON-RPC to /mcp");
            });
            core.route("DELETE", "/mcp", (req, res) -> {
                if (!authorize(req, res)) return;
                mcp.handleDelete(req, res);
            });

            core.start();
            http = core;
            LOG.info("[mineagent] bridge listening on {}:{} (MCP: /mcp)", cfg.host, core.port());
        } catch (IOException e) {
            LOG.error("[mineagent] could not bind {}:{} - {}", cfg.host, cfg.port, e.toString());
        }
    }

    public static synchronized void stopHttp() {
        GENERATION.incrementAndGet();
        if (http != null) {
            http.close();
            http = null;
            LOG.info("[mineagent] bridge closed");
        }
    }

    public static boolean running() {
        return http != null;
    }

    public static int port() {
        return http == null ? -1 : http.port();
    }

    public static synchronized boolean reloadConfig() {
        if (!BridgeConfig.reload()) return false;
        stopHttp();
        startHttp();
        if (running()) BridgeDiscovery.publish();
        else BridgeDiscovery.withdraw();
        return true;
    }

    private static boolean authorize(HttpCore.Request req, HttpCore.Response res) {
        String token = BridgeConfig.get().token;
        if (token == null || token.isBlank()) {
            res.text(500, "no token configured");
            return false;
        }
        String provided = null;
        String header = req.header("authorization");
        if (header != null && header.toLowerCase(Locale.ROOT).startsWith("bearer ")) {
            provided = header.substring(7).trim();
        }
        if (provided == null) provided = req.param("token", null);
        if (provided == null) provided = req.header("x-mineagent-token");
        if (token.equals(provided)) return true;
        res.header("WWW-Authenticate", "Bearer realm=\"mineagent\"").text(401,
                "unauthorized: send 'Authorization: Bearer <token>' (token is in config/mineagent.json)");
        return false;
    }

    private static JsonObject health() {
        BridgeConfig cfg = BridgeConfig.get();
        JsonObject o = Json.obj();
        o.addProperty("ok", true);
        o.addProperty("name", "mineagent-bridge");
        o.addProperty("version", VERSION);
        o.addProperty("bind", cfg.host + ":" + port());
        JsonArray endpoints = Json.arr();
        endpoints.add("POST /mcp");
        endpoints.add("DELETE /mcp");
        o.add("endpoints", endpoints);
        return o;
    }
}
