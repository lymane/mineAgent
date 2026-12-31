package dev.mineagent.bridge.multiblock;

/**
 * Classloader-isolated contract for optional client-side Ponder + Ponderer Lib diagnosis playback.
 * Must not reference any optional mod types.
 */
public interface PonderDiagnosisApi {
    boolean available();

    boolean runtimeReady();

    String unavailableReason();
}
