package dev.mineagent.bridge.multiblock;

/**
 * Thread-safe state machine separating dependency/API availability from live
 * Ponder playback runtime readiness. Zero Minecraft or optional mod imports.
 */
public final class PonderRuntimeState {
    public static final String REASON_NOT_INITIALIZED = "ponder_runtime_not_initialized";
    public static final String REASON_INIT_FAILED = "ponder_runtime_init_failed";

    private final boolean apiAvailable;
    private final String apiUnavailableReason;
    private boolean runtimeReady;
    private String runtimeUnavailableReason;

    private PonderRuntimeState(boolean apiAvailable, String apiUnavailableReason, String runtimeUnavailableReason) {
        this.apiAvailable = apiAvailable;
        this.apiUnavailableReason = apiUnavailableReason;
        this.runtimeReady = false;
        this.runtimeUnavailableReason = runtimeUnavailableReason;
    }

    /** Dependencies and API signatures passed static probing, but runtime has not initialized yet. */
    public static PonderRuntimeState forAvailableApi() {
        return new PonderRuntimeState(true, null, REASON_NOT_INITIALIZED);
    }

    /** Dependencies or required API signatures are missing or incompatible. */
    public static PonderRuntimeState forUnavailableApi(String reason) {
        String resolved = normalize(reason, "ponder_api_unavailable");
        return new PonderRuntimeState(false, resolved, resolved);
    }

    public synchronized boolean apiAvailable() {
        return apiAvailable;
    }

    public synchronized boolean runtimeReady() {
        return apiAvailable && runtimeReady;
    }

    public synchronized String unavailableReason() {
        if (!apiAvailable) {
            return apiUnavailableReason;
        }
        return runtimeReady ? null : runtimeUnavailableReason;
    }

    /** Marks the live playback runtime as initialized and ready. Returns false if API is unavailable. */
    public synchronized boolean markReady() {
        if (!apiAvailable) {
            return false;
        }
        runtimeReady = true;
        runtimeUnavailableReason = null;
        return true;
    }

    /** Marks playback runtime initialization or operation as failed. Never overrides API unavailability. */
    public synchronized void markFailed(String reason) {
        runtimeReady = false;
        if (apiAvailable) {
            runtimeUnavailableReason = normalize(reason, REASON_INIT_FAILED);
        }
    }

    /** Drops runtime readiness after release/world teardown so subsequent sessions re-initialize. */
    public synchronized void markReleased() {
        runtimeReady = false;
        if (apiAvailable) {
            runtimeUnavailableReason = REASON_NOT_INITIALIZED;
        }
    }

    private static String normalize(String value, String fallback) {
        if (value == null || value.isBlank()) {
            return fallback;
        }
        return value.trim();
    }
}
