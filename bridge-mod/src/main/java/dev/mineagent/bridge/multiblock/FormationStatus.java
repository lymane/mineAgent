package dev.mineagent.bridge.multiblock;

/** Live multiblock formation status reported from controller evidence. */
public enum FormationStatus {
    FORMED("formed"),
    NOT_FORMED("not_formed"),
    UNKNOWN("unknown");

    private final String wireValue;

    FormationStatus(String wireValue) {
        this.wireValue = wireValue;
    }

    public String wireValue() {
        return wireValue;
    }
}
