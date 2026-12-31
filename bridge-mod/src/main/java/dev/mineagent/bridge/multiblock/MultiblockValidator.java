package dev.mineagent.bridge.multiblock;

/** Pure data multiblock validator contract decoupled from optional mod classes. */
public interface MultiblockValidator {
    String machineId();

    BlockCoord expectedSize();

    DiagnosisResult validate(String diagnosisId, StructureSnapshot snapshot);
}
