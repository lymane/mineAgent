package dev.mineagent.bridge.map;

import com.google.gson.JsonObject;

/**
 * Client-side map overlay bridge interface (JourneyMap v2).
 * Intentionally references zero {@code journeymap.*} types so common code stays decoupled.
 */
public interface MapOverlayApi {
    boolean ready();

    JsonObject applyOverlay(JsonObject args) throws Exception;

    void clearAll();
}
