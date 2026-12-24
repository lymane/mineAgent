package dev.mineagent.bridge.map;

import com.google.gson.JsonObject;

/**
 * Client-side read-only frontier import interface (MapFrontiers).
 * Intentionally references zero {@code games.alejandrocoria.mapfrontiers.*} types so common code stays decoupled.
 */
public interface MapFrontiersApi {
    boolean ready();

    JsonObject listFrontiers(String dimensionFilter) throws Exception;
}
