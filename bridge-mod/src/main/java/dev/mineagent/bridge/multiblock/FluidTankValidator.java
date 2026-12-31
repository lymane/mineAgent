package dev.mineagent.bridge.multiblock;

import dev.mineagent.bridge.multiblock.ControllerObservation.Axis;
import dev.mineagent.bridge.multiblock.ControllerObservation.ControllerGroup;
import dev.mineagent.bridge.multiblock.ControllerObservation.ObservationStatus;

import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.TreeMap;

/**
 * Offline validator for a fixed 3x4x3 (X/Y/Z, 36 blocks) regular Create fluid tank.
 * Geometric validity and live controller formation status are always evaluated independently.
 */
public final class FluidTankValidator implements MultiblockValidator {
    public static final String MACHINE_ID = "create:fluid_tank";
    public static final BlockCoord EXPECTED_SIZE = new BlockCoord(3, 4, 3);
    public static final int EXPECTED_VOLUME = 36;

    @Override
    public String machineId() {
        return MACHINE_ID;
    }

    @Override
    public BlockCoord expectedSize() {
        return EXPECTED_SIZE;
    }

    @Override
    public DiagnosisResult validate(String diagnosisId, StructureSnapshot snapshot) {
        if (diagnosisId == null || diagnosisId.isBlank()) {
            throw new IllegalArgumentException("diagnosisId must be non-blank");
        }
        Objects.requireNonNull(snapshot, "snapshot");
        snapshot.bounds().requireSize(EXPECTED_SIZE);

        int checkedBlocks = 0;
        int unreadableBlocks = 0;
        int tankBlockCount = 0;
        boolean hasRepairableDefect = false;

        List<StructureIssue> issues = new ArrayList<>();
        Map<String, Integer> materialsMap = new TreeMap<>();
        Map<String, Integer> removalsMap = new TreeMap<>();

        int issueSeq = 1;
        for (CellSample cell : snapshot.cells()) {
            int layer = cell.layer();
            switch (cell.readState()) {
                case UNREADABLE -> {
                    unreadableBlocks++;
                    String reason = cell.unreadableReason();
                    issues.add(new StructureIssue(
                            "issue_" + issueSeq++,
                            IssueType.UNREADABLE,
                            cell.localPos(),
                            cell.worldPos(),
                            layer,
                            null,
                            List.of(),
                            "第 " + layer + " 层位置无法读取（" + reason + "），禁止推测为缺块"));
                }
                case AIR -> {
                    checkedBlocks++;
                    hasRepairableDefect = true;
                    materialsMap.merge(MACHINE_ID, 1, Integer::sum);
                    issues.add(new StructureIssue(
                            "issue_" + issueSeq++,
                            IssueType.MISSING_BLOCK,
                            cell.localPos(),
                            cell.worldPos(),
                            layer,
                            cell.blockId(),
                            List.of(MACHINE_ID),
                            "第 " + layer + " 层缺少一个流体储罐"));
                }
                case BLOCK -> {
                    checkedBlocks++;
                    String actualId = cell.blockId();
                    if (MACHINE_ID.equals(actualId)) {
                        // Visual window/connection state properties intentionally ignored.
                        tankBlockCount++;
                    } else {
                        hasRepairableDefect = true;
                        materialsMap.merge(MACHINE_ID, 1, Integer::sum);
                        removalsMap.merge(actualId, 1, Integer::sum);
                        issues.add(new StructureIssue(
                                "issue_" + issueSeq++,
                                IssueType.WRONG_BLOCK,
                                cell.localPos(),
                                cell.worldPos(),
                                layer,
                                actualId,
                                List.of(MACHINE_ID),
                                "第 " + layer + " 层方块错误：实际为 " + actualId + "，期望为普通流体储罐 " + MACHINE_ID));
                    }
                }
            }
        }

        StructureStatus structureStatus;
        if (unreadableBlocks > 0) {
            structureStatus = StructureStatus.INCOMPLETE;
        } else if (hasRepairableDefect) {
            structureStatus = StructureStatus.INVALID;
        } else {
            structureStatus = StructureStatus.VALID;
        }

        ControllerObservation obs = snapshot.controllerObservation();
        FormationDecision formation = evaluateFormation(snapshot.bounds(), structureStatus, unreadableBlocks, tankBlockCount, obs);

        List<MaterialRequirement> materials = new ArrayList<>(materialsMap.size());
        for (Map.Entry<String, Integer> entry : materialsMap.entrySet()) {
            materials.add(new MaterialRequirement(entry.getKey(), entry.getValue()));
        }

        List<RemovableBlock> removals = new ArrayList<>(removalsMap.size());
        for (Map.Entry<String, Integer> entry : removalsMap.entrySet()) {
            removals.add(new RemovableBlock(entry.getKey(), entry.getValue()));
        }

        return new DiagnosisResult(
                diagnosisId,
                snapshot.snapshotId(),
                MACHINE_ID,
                snapshot.dimension(),
                snapshot.origin(),
                snapshot.size(),
                structureStatus,
                formation.status(),
                formation.reason(),
                checkedBlocks,
                unreadableBlocks,
                snapshot.unreadableRanges(),
                issues,
                materials,
                removals,
                obs);
    }

    private record FormationDecision(FormationStatus status, String reason) {}

    private static FormationDecision evaluateFormation(
            BlockBox targetBounds,
            StructureStatus structureStatus,
            int unreadableBlocks,
            int tankBlockCount,
            ControllerObservation obs
    ) {
        if (unreadableBlocks > 0 || structureStatus == StructureStatus.INCOMPLETE) {
            return new FormationDecision(FormationStatus.UNKNOWN, "structure_incomplete");
        }
        if (obs == null) {
            return new FormationDecision(FormationStatus.UNKNOWN, "controller_observation_missing");
        }
        ObservationStatus obsStatus = obs.status();
        if (obsStatus != ObservationStatus.AVAILABLE) {
            String fallback = switch (obsStatus) {
                case UNAVAILABLE -> "controller_observation_unavailable";
                case PARTIAL -> "controller_observation_partial";
                case CONFLICT -> "controller_observation_conflict";
                default -> "controller_observation_unknown";
            };
            String reason = obs.unavailableReason() != null ? obs.unavailableReason() : fallback;
            return new FormationDecision(FormationStatus.UNKNOWN, reason);
        }

        List<ControllerGroup> groups = obs.groups();
        if (groups.isEmpty()) {
            if (tankBlockCount > 0) {
                return new FormationDecision(FormationStatus.UNKNOWN, "controller_evidence_missing");
            }
            return new FormationDecision(FormationStatus.NOT_FORMED, "no_fluid_tank_present");
        }

        for (ControllerGroup group : groups) {
            if (group == null || !group.ready() || group.controllerPos() == null || group.mainAxis() == null) {
                return new FormationDecision(FormationStatus.UNKNOWN, "controller_not_ready");
            }
            boolean actualInSelection = targetBounds.containsWorld(group.controllerPos());
            if (actualInSelection != group.controllerInSelection()) {
                return new FormationDecision(FormationStatus.UNKNOWN, "controller_in_selection_conflict");
            }
            if (group.actualBounds() != null && !group.actualBounds().containsWorld(group.controllerPos())) {
                return new FormationDecision(FormationStatus.UNKNOWN, "controller_bounds_conflict");
            }
        }

        if (groups.size() > 1) {
            return new FormationDecision(FormationStatus.NOT_FORMED, "multiple_controller_groups");
        }

        ControllerGroup single = groups.get(0);
        boolean actualInSelection = targetBounds.containsWorld(single.controllerPos());
        if (!actualInSelection) {
            return new FormationDecision(FormationStatus.NOT_FORMED, "controller_outside_selection");
        }
        if (single.actualBounds() != null && !targetBounds.equals(single.actualBounds())) {
            return new FormationDecision(FormationStatus.NOT_FORMED, "actual_bounds_mismatch");
        }
        if (single.width() != EXPECTED_SIZE.x()
                || single.height() != EXPECTED_SIZE.y()
                || single.mainAxis() != Axis.Y
                || single.memberCount() != EXPECTED_VOLUME) {
            return new FormationDecision(FormationStatus.NOT_FORMED, "dimensions_mismatch");
        }
        if (single.actualBounds() == null) {
            return new FormationDecision(FormationStatus.UNKNOWN, "controller_bounds_missing");
        }
        if (structureStatus == StructureStatus.VALID) {
            return new FormationDecision(FormationStatus.FORMED, null);
        }
        // A controller claiming full 36-block formation conflicts with observed missing/wrong blocks.
        return new FormationDecision(FormationStatus.UNKNOWN, "controller_observation_conflicts_with_blocks");
    }
}
