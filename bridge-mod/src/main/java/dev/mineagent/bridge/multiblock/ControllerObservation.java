package dev.mineagent.bridge.multiblock;

import java.util.List;
import java.util.Objects;

/** Read-only multiblock controller observation supplied by a machine adapter. */
public record ControllerObservation(
        ObservationStatus status,
        String source,
        List<ControllerGroup> groups,
        String unavailableReason
) {
    public enum ObservationStatus {
        AVAILABLE,
        UNAVAILABLE,
        PARTIAL,
        CONFLICT
    }

    public enum Axis {
        X,
        Y,
        Z
    }

    public record ControllerGroup(
            BlockCoord controllerPos,
            int width,
            int height,
            Axis mainAxis,
            BlockBox actualBounds,
            int memberCount,
            boolean controllerInSelection,
            boolean ready,
            String note
    ) {
        public ControllerGroup {
            if (width < 0) {
                throw new IllegalArgumentException("width must be non-negative: " + width);
            }
            if (height < 0) {
                throw new IllegalArgumentException("height must be non-negative: " + height);
            }
            if (memberCount < 0) {
                throw new IllegalArgumentException("memberCount must be non-negative: " + memberCount);
            }
            note = (note == null || note.isBlank()) ? null : note.trim();
        }
    }

    public ControllerObservation {
        Objects.requireNonNull(status, "status");
        source = (source == null || source.isBlank()) ? null : source.trim();
        groups = groups == null ? List.of() : List.copyOf(groups);
        unavailableReason = (unavailableReason == null || unavailableReason.isBlank())
                ? null
                : unavailableReason.trim();
    }

    public static ControllerObservation unavailable(String reason) {
        String resolved = (reason == null || reason.isBlank()) ? "controller_observation_unavailable" : reason.trim();
        return new ControllerObservation(ObservationStatus.UNAVAILABLE, null, List.of(), resolved);
    }

    public static ControllerObservation available(String source, List<ControllerGroup> groups) {
        return new ControllerObservation(ObservationStatus.AVAILABLE, source, groups, null);
    }

    public static ControllerObservation partial(String source, List<ControllerGroup> groups, String reason) {
        String resolved = (reason == null || reason.isBlank()) ? "controller_observation_partial" : reason.trim();
        return new ControllerObservation(ObservationStatus.PARTIAL, source, groups, resolved);
    }

    public static ControllerObservation conflict(String source, List<ControllerGroup> groups, String reason) {
        String resolved = (reason == null || reason.isBlank()) ? "controller_observation_conflict" : reason.trim();
        return new ControllerObservation(ObservationStatus.CONFLICT, source, groups, resolved);
    }
}
