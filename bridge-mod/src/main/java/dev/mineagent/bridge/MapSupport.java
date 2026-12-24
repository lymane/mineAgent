package dev.mineagent.bridge;

import dev.mineagent.bridge.map.MapFrontiersApi;
import dev.mineagent.bridge.map.MapOverlayApi;
import dev.mineagent.bridge.util.Dist2;
import net.neoforged.fml.ModList;

/**
 * Classloader-isolated entry point for optional client-side map integrations
 * (JourneyMap API v2 and MapFrontiers).
 * Never imports {@code journeymap.*} or {@code games.alejandrocoria.mapfrontiers.*}
 * directly so MineAgent Bridge keeps loading cleanly when map mods are absent.
 */
public final class MapSupport {
    private static volatile boolean initialized;
    private static volatile MapOverlayApi journeyMapApi;
    private static volatile MapFrontiersApi mapFrontiersApi;

    private MapSupport() {}

    public static synchronized void initClient() {
        if (initialized) return;
        initialized = true;
        if (!Dist2.isClient()) return;

        journeyMapApi = loadJourneyMap();
        mapFrontiersApi = loadMapFrontiers();
    }

    private static MapOverlayApi loadJourneyMap() {
        if (!ModList.get().isLoaded("journeymap")) return null;
        try {
            Class.forName("journeymap.api.v2.client.IClientAPI");
        } catch (Throwable absent) {
            MineAgentBridge.LOG.info("[mineagent] JourneyMap detected, but API v2 IClientAPI is unavailable; map overlay disabled");
            return null;
        }
        try {
            Class<?> cls = Class.forName("dev.mineagent.bridge.map.journeymap.JourneyMapBridgeImpl");
            return (MapOverlayApi) cls.getDeclaredConstructor().newInstance();
        } catch (Throwable broken) {
            MineAgentBridge.LOG.warn("[mineagent] JourneyMap bridge failed to load: {}", broken.toString());
            return null;
        }
    }

    private static MapFrontiersApi loadMapFrontiers() {
        if (!ModList.get().isLoaded("mapfrontiers")) return null;
        try {
            Class.forName("games.alejandrocoria.mapfrontiers.api.MapFrontiersAPI");
        } catch (Throwable absent) {
            MineAgentBridge.LOG.info("[mineagent] MapFrontiers detected, but API is unavailable; frontier import disabled");
            return null;
        }
        try {
            Class<?> cls = Class.forName("dev.mineagent.bridge.map.mapfrontiers.MapFrontiersBridgeImpl");
            return (MapFrontiersApi) cls.getDeclaredConstructor().newInstance();
        } catch (Throwable broken) {
            MineAgentBridge.LOG.warn("[mineagent] MapFrontiers bridge failed to load: {}", broken.toString());
            return null;
        }
    }

    public static MapOverlayApi journeyMapApi() {
        if (!initialized) initClient();
        return journeyMapApi;
    }

    public static MapFrontiersApi mapFrontiersApi() {
        if (!initialized) initClient();
        return mapFrontiersApi;
    }

    public static boolean hasJourneyMap() {
        return journeyMapApi() != null;
    }

    public static boolean isJourneyMapReady() {
        MapOverlayApi api = journeyMapApi();
        if (api == null) return false;
        try {
            return api.ready();
        } catch (Throwable t) {
            return false;
        }
    }

    public static boolean hasMapFrontiers() {
        return mapFrontiersApi() != null;
    }

    public static boolean isMapFrontiersReady() {
        MapFrontiersApi api = mapFrontiersApi();
        if (api == null) return false;
        try {
            return api.ready();
        } catch (Throwable t) {
            return false;
        }
    }

    public static void clearJourneyMapOverlays() {
        MapOverlayApi api = journeyMapApi;
        if (api == null) return;
        try {
            api.clearAll();
        } catch (Throwable t) {
            MineAgentBridge.LOG.warn("[mineagent] failed to clear JourneyMap overlays: {}", t.toString());
        }
    }
}
