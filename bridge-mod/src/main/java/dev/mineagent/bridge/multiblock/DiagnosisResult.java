package dev.mineagent.bridge.multiblock;

import java.util.List;
import java.util.Objects;

/** Immutable output of multiblock validation, keeping geometry and formation status strictly distinct. */
public record DiagnosisResult(
        String diagnosisId,
        String snapshotId,
        String machine,
        String dimension,
        BlockCoord origin,
        BlockCoord size,
        StructureStatus structureStatus,
        FormationStatus formationStatus,
        String formationReason,
        int checkedBlocks,
        int unreadableBlocks,
        List<UnreadableRange> unreadableRanges,
        List<StructureIssue> issues,
        List<MaterialRequirement> materials,
        List<RemovableBlock> removals,
        ControllerObservation controllerEvidence
) {
    public DiagnosisResult {
        diagnosisId = requireNonBlank(diagnosisId, "diagnosisId");
        snapshotId = requireNonBlank(snapshotId, "snapshotId");
        machine = requireNonBlank(machine, "machine");
        dimension = requireNonBlank(dimension, "dimension");
        Objects.requireNonNull(origin, "origin");
        Objects.requireNonNull(size, "size");
        Objects.requireNonNull(structureStatus, "structureStatus");
        Objects.requireNonNull(formationStatus, "formationStatus");
        formationReason = (formationReason == null || formationReason.isBlank())
                ? null
                : formationReason.trim();
        if (checkedBlocks < 0) {
            throw new IllegalArgumentException("checkedBlocks must be non-negative: " + checkedBlocks);
        }
        if (unreadableBlocks < 0) {
            throw new IllegalArgumentException("unreadableBlocks must be non-negative: " + unreadableBlocks);
        }
        unreadableRanges = unreadableRanges == null ? List.of() : List.copyOf(unreadableRanges);
        issues = issues == null ? List.of() : List.copyOf(issues);
        materials = materials == null ? List.of() : List.copyOf(materials);
        removals = removals == null ? List.of() : List.copyOf(removals);
        if (controllerEvidence == null) {
            controllerEvidence = ControllerObservation.unavailable("controller_observation_missing");
        }
    }

    private static String requireNonBlank(String value, String field) {
        if (value == null || value.isBlank()) {
            throw new IllegalArgumentException(field + " must be non-blank");
        }
        return value.trim();
    }

    public int issueCount() {
        return issues.size();
    }

    /** True ONLY when geometry is fully valid AND controller evidence confirms target formation. */
    public boolean isTargetFormed() {
        return structureStatus == StructureStatus.VALID && formationStatus == FormationStatus.FORMED;
    }

    /** True ONLY when read is complete, structure is invalid, and at least one repairable issue exists. */
    public boolean hasRepairableIssues() {
        if (structureStatus != StructureStatus.INVALID || unreadableBlocks > 0) {
            return false;
        }
        for (StructureIssue issue : issues) {
            if (issue.isRepairable()) {
                return true;
            }
        }
        return false;
    }

    /** Returns null when preview animation is allowed, or a stable machine-readable block reason. */
    public String previewBlockedReason(boolean ponderAvailable) {
        if (structureStatus == StructureStatus.INCOMPLETE || unreadableBlocks > 0) {
            return "structure_incomplete";
        }
        if (!hasRepairableIssues()) {
            if (structureStatus == StructureStatus.VALID && formationStatus == FormationStatus.NOT_FORMED) {
                return "formation_only_no_repair_evidence";
            }
            if (structureStatus == StructureStatus.VALID) {
                return "no_issues";
            }
            return "no_repairable_issues";
        }
        if (!ponderAvailable) {
            return "ponder_unavailable";
        }
        return null;
    }
}
