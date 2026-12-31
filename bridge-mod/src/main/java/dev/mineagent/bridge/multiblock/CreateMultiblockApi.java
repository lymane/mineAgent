package dev.mineagent.bridge.multiblock;

import java.util.List;

/**
 * Classloader-isolated contract for optional Create multiblock read-only inspection.
 * Must not reference any optional mod or Minecraft types.
 */
public interface CreateMultiblockApi {
    boolean available();

    String adapterVersion();

    String unavailableReason();

    /**
     * Reads Create fluid tank controller observations synchronously on the server thread
     * without force-loading chunks or invoking mutating connectivity methods.
     */
    ControllerObservation observeFluidTanks(Object serverLevel, BlockBox targetBounds, List<CellSample> cells);
}
