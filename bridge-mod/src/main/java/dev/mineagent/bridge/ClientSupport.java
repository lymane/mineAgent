// Adapted from AgentInMinecraft v0.5.0-rc.3 (MIT License, Copyright (c) 2026 TomUWU)
package dev.mineagent.bridge;

import dev.mineagent.bridge.client.ClientApi;
import dev.mineagent.bridge.util.Dist2;

/** Reflective entry point for client-only capabilities. */
public final class ClientSupport {
    private static final ClientApi API = load();

    private ClientSupport() {}

    private static ClientApi load() {
        if (!Dist2.isClient()) return null;
        try {
            Class<?> cls = Class.forName("dev.mineagent.bridge.client.ClientApiImpl");
            return (ClientApi) cls.getDeclaredConstructor().newInstance();
        } catch (Throwable t) {
            MineAgentBridge.LOG.warn("[mineagent] client bridge unavailable: {}", t.toString());
            return null;
        }
    }

    public static ClientApi get() {
        return API;
    }

    public static boolean available() {
        return API != null;
    }
}
