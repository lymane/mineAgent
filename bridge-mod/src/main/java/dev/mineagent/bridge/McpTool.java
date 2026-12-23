// Adapted from AgentInMinecraft v0.5.0-rc.3 (MIT License, Copyright (c) 2026 TomUWU)
package dev.mineagent.bridge;

import com.google.gson.JsonObject;

/** One MCP tool exposed by MineAgent Bridge. */
public interface McpTool {
    String name();

    String description();

    /** JSON Schema object describing the arguments. */
    JsonObject inputSchema();

    McpResult call(JsonObject args) throws Exception;
}
