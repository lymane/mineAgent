package dev.mineagent.bridge.multiblock;

/** Standardized multiblock diagnosis issue categories. */
public enum IssueType {
    MISSING_BLOCK("missing_block"),
    WRONG_BLOCK("wrong_block"),
    WRONG_FACING("wrong_facing"),
    UNEXPECTED_BLOCK("unexpected_block"),
    INVALID_PORT("invalid_port"),
    INVALID_SIZE("invalid_size"),
    INVALID_COMPONENT("invalid_component"),
    UNREADABLE("unreadable");

    private final String wireValue;

    IssueType(String wireValue) {
        this.wireValue = wireValue;
    }

    public String wireValue() {
        return wireValue;
    }
}
