package dev.mineagent.bridge.multiblock;

/**
 * Classloader-isolated contract for optional Create multiblock read-only inspection.
 * Must not reference any optional mod types.
 */
public interface CreateMultiblockApi {
    boolean available();

    String adapterVersion();

    String unavailableReason();
}
