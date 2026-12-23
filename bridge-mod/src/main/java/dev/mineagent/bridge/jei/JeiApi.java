package dev.mineagent.bridge.jei;

import com.google.gson.JsonObject;

/**
 * Client-side JEI bookmark bridge interface.
 * Intentionally references zero {@code mezz.jei.*} types so common code stays decoupled.
 */
public interface JeiApi {
    boolean available();

    JsonObject bookmark(String action, String itemId, String recipeId, String recipeType) throws Exception;
}
