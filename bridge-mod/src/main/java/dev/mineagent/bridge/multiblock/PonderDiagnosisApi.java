package dev.mineagent.bridge.multiblock;

/**
 * Classloader-isolated contract for optional client-side Ponder + Ponderer Lib diagnosis playback.
 * Separates dependency/API availability ({@link #available()}) from live playback runtime
 * readiness ({@link #runtimeReady()}). Must not reference any optional mod types.
 */
public interface PonderDiagnosisApi {
    /** True when required client dependencies and runtime API signatures are present. */
    boolean available();

    /** True ONLY after the live playback runtime has explicitly initialized and remains active. */
    boolean runtimeReady();

    /** Null when ready; otherwise a stable reason explaining why playback is unavailable or not ready. */
    String unavailableReason();

    /** Signals successful live playback runtime initialization (wired by LYM-23). */
    boolean markRuntimeReady();

    /** Signals playback runtime initialization failure with a reason (wired by LYM-23). */
    void markRuntimeFailed(String reason);

    /** Signals playback runtime release/teardown, dropping readiness back to not-initialized. */
    void markRuntimeReleased();

    /**
     * Production entry point: compiles and opens a single temporary Ponder scene backed by an
     * external {@link PonderSceneSpec}. Returns a JSON object string summarizing outcome/state.
     */
    default String playSingleSceneJson(PonderSceneSpec spec) {
        return "{\"ok\":false,\"reason\":\"ponder_playback_not_supported\"}";
    }

    /** Replays the currently active temporary Ponder scene from its backup. */
    default String replayActiveSceneJson() {
        return "{\"ok\":false,\"reason\":\"ponder_playback_not_supported\"}";
    }

    /** Idempotently closes the active temporary Ponder scene and releases its PlaybackSession. */
    default String closeActiveSceneJson() {
        return "{\"ok\":false,\"reason\":\"ponder_playback_not_supported\"}";
    }

    /** Returns a JSON object string describing current playback runtime stats and stream counters. */
    default String playbackStatusJson() {
        return "{\"available\":" + available() + ",\"runtimeReady\":" + runtimeReady() + "}";
    }

    /** Releases active UI/session/engine resources and drops runtime readiness. */
    default void releaseRuntime() {
        markRuntimeReleased();
    }

    /**
     * Client-only dev verification entry point (never exposed as an MCP tool).
     * {@code action}: {@code open} | {@code replay} | {@code close} | {@code recompile} | {@code verify} | {@code status}.
     */
    default String runDevSingleGapVerificationJson(String action) {
        return "{\"ok\":false,\"reason\":\"ponder_playback_not_supported\"}";
    }
}
