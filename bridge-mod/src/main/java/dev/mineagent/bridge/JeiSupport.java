package dev.mineagent.bridge;

import dev.mineagent.bridge.jei.JeiApi;
import dev.mineagent.bridge.util.Dist2;
import net.neoforged.fml.ModList;

/**
 * Reflective entry point for optional client-side JEI bookmark integration.
 * Never imports {@code mezz.jei.*} directly so packs without JEI (or with older
 * JEI versions lacking {@code IBookmarkManager}) keep loading cleanly.
 */
public final class JeiSupport {
    private static final JeiApi API = load();

    private JeiSupport() {}

    private static JeiApi load() {
        if (!Dist2.isClient()) return null;
        if (!ModList.get().isLoaded("jei")) return null;
        try {
            Class.forName("mezz.jei.api.runtime.IBookmarkManager");
        } catch (Throwable absent) {
            MineAgentBridge.LOG.info("[mineagent] JEI detected, but IBookmarkManager is unavailable; bookmark tool disabled");
            return null;
        }
        try {
            Class<?> cls = Class.forName("dev.mineagent.bridge.jei.JeiBridgeImpl");
            return (JeiApi) cls.getDeclaredConstructor().newInstance();
        } catch (Throwable broken) {
            MineAgentBridge.LOG.warn("[mineagent] JEI bookmark bridge failed to load: {}", broken.toString());
            return null;
        }
    }

    public static JeiApi get() {
        return API;
    }

    public static boolean installed() {
        return API != null;
    }
}
