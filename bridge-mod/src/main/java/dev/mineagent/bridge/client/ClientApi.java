// Adapted from AgentInMinecraft v0.5.0-rc.3 (MIT License, Copyright (c) 2026 TomUWU)
package dev.mineagent.bridge.client;

import com.google.gson.JsonObject;

/** Client-only capabilities, isolated from dedicated server class loading. */
public interface ClientApi {
    boolean worldLoaded();

    JsonObject clientInfo();

    JsonObject highlight(JsonObject args);

    void clearHighlights();
}
