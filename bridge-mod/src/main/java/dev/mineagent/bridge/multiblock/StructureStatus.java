package dev.mineagent.bridge.multiblock;

/** Overall geometric validation status for a multiblock snapshot. */
public enum StructureStatus {
    VALID("valid"),
    INVALID("invalid"),
    INCOMPLETE("incomplete");

    private final String wireValue;

    StructureStatus(String wireValue) {
        this.wireValue = wireValue;
    }

    public String wireValue() {
        return wireValue;
    }
}
