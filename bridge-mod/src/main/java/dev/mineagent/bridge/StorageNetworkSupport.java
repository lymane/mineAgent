package dev.mineagent.bridge;

import dev.mineagent.bridge.storage.StorageNetworkApi;
import net.neoforged.fml.ModList;

/**
 * Classloader-isolated entry point for optional storage network integrations (AE2 / RS2).
 * Never imports {@code appeng.*} or RS classes directly so MineAgent Bridge keeps loading
 * cleanly when storage mods are absent.
 */
public final class StorageNetworkSupport {
    private static volatile boolean initialized;
    private static volatile StorageNetworkApi ae2Api;
    private static volatile StorageNetworkApi rs2Api;

    private StorageNetworkSupport() {}

    public static synchronized void init() {
        if (initialized) return;
        initialized = true;
        ae2Api = loadAe2();
        rs2Api = loadRs2();
    }

    private static StorageNetworkApi loadAe2() {
        if (!ModList.get().isLoaded("ae2")) return null;
        try {
            Class.forName("appeng.api.networking.GridHelper");
        } catch (Throwable absent) {
            MineAgentBridge.LOG.info("[mineagent] AE2 detected, but GridHelper API is unavailable; storage bridge disabled");
            return null;
        }
        try {
            Class<?> cls = Class.forName("dev.mineagent.bridge.storage.ae2.Ae2StorageNetworkApi");
            return (StorageNetworkApi) cls.getDeclaredConstructor().newInstance();
        } catch (Throwable broken) {
            MineAgentBridge.LOG.warn("[mineagent] AE2 storage bridge failed to load: {}", broken.toString());
            return null;
        }
    }

    private static StorageNetworkApi loadRs2() {
        if (!ModList.get().isLoaded("refinedstorage")) return null;
        try {
            Class<?> cls = Class.forName("dev.mineagent.bridge.storage.rs.Rs2StorageNetworkApi");
            return (StorageNetworkApi) cls.getDeclaredConstructor().newInstance();
        } catch (Throwable absentOrBroken) {
            MineAgentBridge.LOG.debug("[mineagent] RS2 storage bridge unavailable: {}", absentOrBroken.toString());
            return null;
        }
    }

    public static StorageNetworkApi ae2Api() {
        if (!initialized) init();
        return ae2Api;
    }

    public static StorageNetworkApi rs2Api() {
        if (!initialized) init();
        return rs2Api;
    }

    public static boolean hasAe2() {
        return ae2Api() != null;
    }

    public static boolean isAe2Ready() {
        StorageNetworkApi api = ae2Api();
        if (api == null) return false;
        try {
            return api.available();
        } catch (Throwable t) {
            return false;
        }
    }

    public static boolean hasRs2() {
        return rs2Api() != null;
    }

    public static boolean isRs2Ready() {
        StorageNetworkApi api = rs2Api();
        if (api == null) return false;
        try {
            return api.available();
        } catch (Throwable t) {
            return false;
        }
    }

    public static boolean installed() {
        return hasAe2() || hasRs2();
    }
}
