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
}
