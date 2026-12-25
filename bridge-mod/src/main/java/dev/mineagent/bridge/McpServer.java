// Adapted from AgentInMinecraft v0.5.0-rc.3 (MIT License, Copyright (c) 2026 TomUWU)
package dev.mineagent.bridge;

import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;

import java.nio.charset.StandardCharsets;

/** Model Context Protocol over Streamable HTTP (JSON-RPC 2.0 on POST). */
public final class McpServer {
    private static final String DEFAULT_PROTOCOL = "2025-06-18";
    private static final String[] KNOWN_PROTOCOLS = {"2025-06-18", "2025-03-26", "2024-11-05"};

    private final ToolRegistry tools;
    private final McpSessions sessions;

    public McpServer(ToolRegistry tools) {
        this.tools = tools;
        this.sessions = new McpSessions(McpSessions::now, MineAgentBridge::sessionEpoch);
    }

    public void handlePost(HttpCore.Request req, HttpCore.Response res) {
        String body = req.bodyText().trim();
        if (body.isEmpty()) {
            res.text(400, "empty body");
            return;
        }
        JsonElement parsed;
        try {
            parsed = JsonParser.parseString(body);
        } catch (Exception e) {
            res.status(400);
            res.headers.put("Content-Type", "application/json");
            res.body = error(null, -32700, "parse error: " + e.getMessage()).toString().getBytes(StandardCharsets.UTF_8);
            return;
        }

        String header = req.header(McpSessions.HEADER);
        if (parsed.isJsonObject() && "initialize".equals(Json.str(parsed.getAsJsonObject(), "method", null))) {
            if (header != null || !parsed.getAsJsonObject().has("id") || parsed.getAsJsonObject().get("id").isJsonNull()) {
                res.text(400, "initialize requires a request id and no existing session");
                return;
            }
            JsonObject response = handleOne(parsed);
            if (response != null && response.has("result")) {
                try {
                    res.header(McpSessions.HEADER, sessions.open().id);
                } catch (IllegalStateException full) {
                    res.text(503, full.getMessage());
                    return;
                }
            }
            res.json(200, response);
            return;
        }
        McpSessions.Session session = requireSession(req, res);
        if (session == null) return;
        dispatch(parsed, res);
    }

    private McpSessions.Session requireSession(HttpCore.Request req, HttpCore.Response res) {
        String header = req.header(McpSessions.HEADER);
        if (header == null || header.isBlank()) {
            res.text(400, "Mcp-Session-Id required; initialize first");
            return null;
        }
        McpSessions.Session session = sessions.lookup(header);
        if (session == null) res.text(404, "MCP session ended; initialize a new session");
        return session;
    }

    public void handleDelete(HttpCore.Request req, HttpCore.Response res) {
        McpSessions.Session session = requireSession(req, res);
        if (session == null) return;
        sessions.close(session);
        res.status(204);
    }

    private void dispatch(JsonElement parsed, HttpCore.Response res) {
        if (parsed.isJsonArray()) {
            JsonArray out = Json.arr();
            for (JsonElement el : parsed.getAsJsonArray()) {
                JsonObject one = el.isJsonObject() && "initialize".equals(Json.str(el.getAsJsonObject(), "method", null))
                        ? error(el.getAsJsonObject().get("id"), -32600, "initialize must be sent separately")
                        : handleOne(el);
                if (one != null) out.add(one);
            }
            if (out.isEmpty()) {
                res.status(202).headers.put("Content-Type", "application/json");
            } else {
                res.status(200);
                res.headers.put("Content-Type", "application/json");
                res.body = out.toString().getBytes(StandardCharsets.UTF_8);
            }
            return;
        }

        JsonObject response = handleOne(parsed);
        if (response == null) {
            res.status(202);
            return;
        }
        res.json(200, response);
    }

    private JsonObject handleOne(JsonElement el) {
        if (el == null || !el.isJsonObject()) {
            return error(null, -32600, "invalid request");
        }
        JsonObject msg = el.getAsJsonObject();
        String method = Json.str(msg, "method", null);
        JsonElement id = msg.get("id");
        boolean notification = id == null || id.isJsonNull();
        JsonObject params = Json.sub(msg, "params");
        if (method == null) {
            return notification ? null : error(id, -32600, "missing method");
        }

        try {
            switch (method) {
                case "initialize": {
                    JsonObject result = Json.obj();
                    String requested = Json.str(params, "protocolVersion", DEFAULT_PROTOCOL);
                    result.addProperty("protocolVersion", pickProtocol(requested));
                    JsonObject caps = Json.obj();
                    JsonObject toolsCap = Json.obj();
                    toolsCap.addProperty("listChanged", false);
                    caps.add("tools", toolsCap);
                    result.add("capabilities", caps);
                    JsonObject info = Json.obj();
                    info.addProperty("name", "mineagent-bridge");
                    info.addProperty("title", "MineAgent Bridge");
                    info.addProperty("version", MineAgentBridge.VERSION);
                    result.add("serverInfo", info);
                    result.addProperty("instructions",
                            "MineAgent bridge for private singleplayer worlds on loopback (127.0.0.1) with Bearer token protection. "
                                    + "Provides read-only world, inventory, recipe, quest, and storage network inspection, optional client UI integrations, "
                                    + "and private-singleplayer two-tier command execution via mc_run_command when allowCommands is enabled "
                                    + "(Tier-1 safe allowlist vs. Tier-2 confirmed commands; multiplayer, LAN, and fake players are disabled).");
                    return result(id, result);
                }
                case "ping":
                    return result(id, Json.obj());
                case "tools/list":
                    return result(id, toolsList());
                case "tools/call":
                    return result(id, toolsCall(params));
                case "notifications/initialized":
                case "notifications/cancelled":
                case "notifications/roots/list_changed":
                case "notifications/progress":
                    return null;
                case "resources/list":
                    return result(id, emptyList("resources"));
                case "prompts/list":
                    return result(id, emptyList("prompts"));
                case "completion/complete":
                    return result(id, Json.obj());
                default:
                    return notification ? null : error(id, -32601, "method not found: " + method);
            }
        } catch (ToolFailure e) {
            return notification ? null : error(id, e.code, e.getMessage());
        } catch (Exception e) {
            MineAgentBridge.LOG.warn("[mineagent] mcp {} failed", method, e);
            return notification ? null : error(id, -32603, "internal error: " + e);
        }
    }

    private JsonObject toolsList() {
        JsonObject result = Json.obj();
        result.add("tools", tools.toJson());
        return result;
    }

    private JsonObject toolsCall(JsonObject params) {
        String name = Json.str(params, "name", null);
        if (name == null || name.isBlank()) throw new ToolFailure(-32602, "missing tool name");
        McpTool tool = tools.get(name);
        if (tool == null) throw new ToolFailure(-32602, "unknown tool: " + name);
        JsonObject args = Json.sub(params, "arguments");
        if (args == null) args = Json.obj();
        McpResult out;
        try {
            out = tools.call(name, args);
        } catch (ToolFailure e) {
            out = McpResult.error(e.getMessage());
        } catch (Exception e) {
            MineAgentBridge.LOG.warn("[mineagent] tool {} failed", name, e);
            out = McpResult.error(name + " failed: " + e);
        }
        if (out == null) out = McpResult.error(name + " returned no result");
        return out.toJson();
    }

    private static JsonObject emptyList(String key) {
        JsonObject o = Json.obj();
        o.add(key, Json.arr());
        return o;
    }

    private static String pickProtocol(String requested) {
        for (String known : KNOWN_PROTOCOLS) {
            if (known.equals(requested)) return requested;
        }
        return DEFAULT_PROTOCOL;
    }

    private static JsonObject result(JsonElement id, JsonObject result) {
        JsonObject o = Json.obj();
        o.addProperty("jsonrpc", "2.0");
        o.add("id", id == null ? com.google.gson.JsonNull.INSTANCE : id);
        o.add("result", result);
        return o;
    }

    private static JsonObject error(JsonElement id, int code, String message) {
        JsonObject o = Json.obj();
        o.addProperty("jsonrpc", "2.0");
        o.add("id", id == null ? com.google.gson.JsonNull.INSTANCE : id);
        JsonObject err = Json.obj();
        err.addProperty("code", code);
        err.addProperty("message", message == null ? "error" : message);
        o.add("error", err);
        return o;
    }

    public static final class ToolFailure extends RuntimeException {
        public final int code;

        public ToolFailure(int code, String message) {
            super(message);
            this.code = code;
        }
    }
}
