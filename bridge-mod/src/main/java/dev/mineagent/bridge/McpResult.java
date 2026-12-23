// Adapted from AgentInMinecraft v0.5.0-rc.3 (MIT License, Copyright (c) 2026 TomUWU)
package dev.mineagent.bridge;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;

/** One MCP {@code tools/call} result: text content blocks. */
public final class McpResult {
    private final JsonArray content = Json.arr();
    private boolean isError;

    public static McpResult text(String s) {
        return new McpResult().addText(s);
    }

    public static McpResult error(String s) {
        return new McpResult().addText(s).asError();
    }

    public McpResult addText(String s) {
        JsonObject item = Json.obj();
        item.addProperty("type", "text");
        item.addProperty("text", s == null ? "" : s);
        content.add(item);
        return this;
    }

    public McpResult asError() {
        this.isError = true;
        return this;
    }

    public JsonObject toJson() {
        JsonObject o = Json.obj();
        o.add("content", content);
        if (isError) o.addProperty("isError", true);
        return o;
    }
}
