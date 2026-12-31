package dev.mineagent.bridge.multiblock;

import dev.mineagent.bridge.multiblock.ControllerObservation.Axis;
import dev.mineagent.bridge.multiblock.ControllerObservation.ControllerGroup;
import dev.mineagent.bridge.multiblock.ControllerObservation.ObservationStatus;

import java.util.ArrayList;
import java.util.Comparator;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.TreeMap;

/**
 * Pure-JDK aggregator translating read-only Create fluid tank member and controller samples
 * into a deterministic {@link ControllerObservation}.
 *
 * <p>Holds zero Minecraft, NeoForge, or Create dependencies so all formation edge cases
 * can be verified offline with pure JDK 21.
 */
public final class CreateTankAdapter {
    public static final String DEFAULT_SOURCE = "create:fluid_tank_adapter";

    private static final Comparator<BlockCoord> COORD_YZX_ORDER = Comparator
            .comparingInt(BlockCoord::y)
            .thenComparingInt(BlockCoord::z)
            .thenComparingInt(BlockCoord::x);

    private CreateTankAdapter() {}

    public enum MemberReadStatus {
        OK,
        UNREADABLE_CELL,
        BLOCK_ENTITY_MISSING,
        TYPE_MISMATCH,
        CONTROLLER_POS_MISSING
    }

    /** Immutable read-only observation of a single regular fluid tank block inside the selection. */
    public record TankMemberSample(
            BlockCoord pos,
            MemberReadStatus status,
            BlockCoord controllerPos
    ) {
        public TankMemberSample {
            Objects.requireNonNull(pos, "pos");
            Objects.requireNonNull(status, "status");
            if (status == MemberReadStatus.OK) {
                Objects.requireNonNull(controllerPos, "controllerPos must be non-null when status is OK");
            } else {
                controllerPos = null;
            }
        }

        public static TankMemberSample ok(BlockCoord pos, BlockCoord controllerPos) {
            return new TankMemberSample(pos, MemberReadStatus.OK, controllerPos);
        }

        public static TankMemberSample unreadableCell(BlockCoord pos) {
            return new TankMemberSample(pos, MemberReadStatus.UNREADABLE_CELL, null);
        }

        public static TankMemberSample blockEntityMissing(BlockCoord pos) {
            return new TankMemberSample(pos, MemberReadStatus.BLOCK_ENTITY_MISSING, null);
        }

        public static TankMemberSample typeMismatch(BlockCoord pos) {
            return new TankMemberSample(pos, MemberReadStatus.TYPE_MISMATCH, null);
        }

        public static TankMemberSample controllerPosMissing(BlockCoord pos) {
            return new TankMemberSample(pos, MemberReadStatus.CONTROLLER_POS_MISSING, null);
        }
    }

    public enum ControllerReadStatus {
        OK,
        CHUNK_UNLOADED,
        BLOCK_ENTITY_MISSING,
        TYPE_MISMATCH,
        NOT_CONTROLLER,
        NOT_READY
    }

    /** Immutable read-only observation of a referenced Create fluid tank controller block entity. */
    public record ControllerSample(
            BlockCoord controllerPos,
            ControllerReadStatus status,
            int width,
            int height,
            Axis mainAxis,
            boolean ready,
            String note
    ) {
        public ControllerSample {
            Objects.requireNonNull(controllerPos, "controllerPos");
            Objects.requireNonNull(status, "status");
            if (width < 0) {
                throw new IllegalArgumentException("width must be non-negative: " + width);
            }
            if (height < 0) {
                throw new IllegalArgumentException("height must be non-negative: " + height);
            }
            note = (note == null || note.isBlank()) ? null : note.trim();
        }

        public static ControllerSample ok(
                BlockCoord controllerPos,
                int width,
                int height,
                Axis mainAxis,
                String note
        ) {
            return new ControllerSample(controllerPos, ControllerReadStatus.OK, width, height, mainAxis, true, note);
        }

        public static ControllerSample chunkUnloaded(BlockCoord controllerPos) {
            return new ControllerSample(controllerPos, ControllerReadStatus.CHUNK_UNLOADED, 0, 0, null, false,
                    "controller_chunk_unloaded");
        }

        public static ControllerSample blockEntityMissing(BlockCoord controllerPos) {
            return new ControllerSample(controllerPos, ControllerReadStatus.BLOCK_ENTITY_MISSING, 0, 0, null, false,
                    "controller_block_entity_missing");
        }

        public static ControllerSample typeMismatch(BlockCoord controllerPos) {
            return new ControllerSample(controllerPos, ControllerReadStatus.TYPE_MISMATCH, 0, 0, null, false,
                    "controller_type_mismatch");
        }

        public static ControllerSample notController(BlockCoord controllerPos) {
            return new ControllerSample(controllerPos, ControllerReadStatus.NOT_CONTROLLER, 0, 0, null, false,
                    "controller_target_not_controller");
        }

        public static ControllerSample notReady(BlockCoord controllerPos, String note) {
            String reason = (note == null || note.isBlank()) ? "controller_not_ready" : note.trim();
            return new ControllerSample(controllerPos, ControllerReadStatus.NOT_READY, 0, 0, null, false, reason);
        }
    }

    /**
     * Computes the inclusive world bounding box of a formed Create fluid tank from its
     * minimum-corner controller position, width, height, and main connection axis.
     */
    public static BlockBox computeActualBounds(
            BlockCoord controllerPos,
            int width,
            int height,
            Axis mainAxis
    ) {
        Objects.requireNonNull(controllerPos, "controllerPos");
        Objects.requireNonNull(mainAxis, "mainAxis");
        if (width < 1 || height < 1) {
            throw new IllegalArgumentException(
                    "controller dimensions must be positive: width=" + width + ", height=" + height);
        }

        int dx;
        int dy;
        int dz;
        switch (mainAxis) {
            case Y -> {
                dx = width;
                dy = height;
                dz = width;
            }
            case X -> {
                dx = height;
                dy = width;
                dz = width;
            }
            case Z -> {
                dx = width;
                dy = width;
                dz = height;
            }
            default -> throw new IllegalArgumentException("unsupported axis: " + mainAxis);
        }

        long maxX = (long) controllerPos.x() + dx - 1L;
        long maxY = (long) controllerPos.y() + dy - 1L;
        long maxZ = (long) controllerPos.z() + dz - 1L;
        if (maxX > Integer.MAX_VALUE || maxY > Integer.MAX_VALUE || maxZ > Integer.MAX_VALUE) {
            throw new IllegalArgumentException(
                    "controller bounds overflow for pos=" + controllerPos
                            + ", width=" + width + ", height=" + height + ", axis=" + mainAxis);
        }
        return BlockBox.fromCorners(controllerPos, new BlockCoord((int) maxX, (int) maxY, (int) maxZ));
    }

    /**
     * Aggregates per-block tank member samples and unique controller samples into an immutable
     * {@link ControllerObservation}. Conflict reasons take precedence over partial reasons.
     */
    public static ControllerObservation observe(
            BlockBox targetBounds,
            List<CellSample> cells,
            List<TankMemberSample> members,
            Map<BlockCoord, ControllerSample> controllers,
            String source
    ) {
        Objects.requireNonNull(targetBounds, "targetBounds");
        Objects.requireNonNull(cells, "cells");
        if (cells.size() != targetBounds.volume()) {
            throw new IllegalArgumentException(
                    "cells count " + cells.size() + " does not match targetBounds volume " + targetBounds.volume());
        }
        List<TankMemberSample> safeMembers = members == null ? List.of() : members;
        Map<BlockCoord, ControllerSample> safeControllers = controllers == null ? Map.of() : controllers;
        String normalizedSource = (source == null || source.isBlank()) ? DEFAULT_SOURCE : source.trim();

        int unreadableCount = 0;
        Set<BlockCoord> tankPositions = new HashSet<>();
        Map<BlockCoord, CellSample> cellByPos = new HashMap<>(cells.size() * 2);
        for (CellSample cell : cells) {
            Objects.requireNonNull(cell, "cell");
            cellByPos.put(cell.worldPos(), cell);
            if (cell.isUnreadable()) {
                unreadableCount++;
            } else if (cell.readState() == CellSample.ReadState.BLOCK
                    && FluidTankValidator.MACHINE_ID.equals(cell.blockId())) {
                tankPositions.add(cell.worldPos());
            }
        }

        String conflictReason = null;
        String partialReason = null;
        if (unreadableCount > 0) {
            partialReason = "structure_incomplete";
        }

        Set<BlockCoord> seenMemberPositions = new HashSet<>(safeMembers.size() * 2);
        Map<BlockCoord, BlockCoord> ownerByPos = new HashMap<>(safeMembers.size() * 2);
        Map<BlockCoord, List<BlockCoord>> membersByController = new TreeMap<>(COORD_YZX_ORDER);

        for (TankMemberSample member : safeMembers) {
            if (member == null) {
                conflictReason = firstNonNull(conflictReason, "null_member_observation");
                continue;
            }
            BlockCoord pos = member.pos();
            if (!seenMemberPositions.add(pos)) {
                conflictReason = firstNonNull(conflictReason, "duplicate_member_observation");
                continue;
            }
            if (!tankPositions.contains(pos)) {
                conflictReason = firstNonNull(conflictReason, "unexpected_member_position");
                continue;
            }
            switch (member.status()) {
                case OK -> {
                    ownerByPos.put(pos, member.controllerPos());
                    membersByController
                            .computeIfAbsent(member.controllerPos(), ignored -> new ArrayList<>())
                            .add(pos);
                }
                case UNREADABLE_CELL -> partialReason = firstNonNull(partialReason, "member_chunk_unloaded");
                case BLOCK_ENTITY_MISSING -> partialReason = firstNonNull(partialReason, "tank_block_entity_not_ready");
                case CONTROLLER_POS_MISSING -> partialReason = firstNonNull(partialReason, "controller_pos_missing");
                case TYPE_MISMATCH -> conflictReason = firstNonNull(conflictReason, "tank_block_entity_type_mismatch");
            }
        }

        if (!seenMemberPositions.containsAll(tankPositions)) {
            partialReason = firstNonNull(partialReason, "missing_member_observation");
        }

        List<ControllerGroup> groups = new ArrayList<>(membersByController.size());
        for (Map.Entry<BlockCoord, List<BlockCoord>> entry : membersByController.entrySet()) {
            BlockCoord controllerPos = entry.getKey();
            List<BlockCoord> memberList = entry.getValue();
            boolean inSelection = targetBounds.containsWorld(controllerPos);

            boolean controllerBlockMismatch = false;
            if (inSelection) {
                CellSample ctrlCell = cellByPos.get(controllerPos);
                if (ctrlCell != null && ctrlCell.isReadable()
                        && (ctrlCell.readState() != CellSample.ReadState.BLOCK
                        || !FluidTankValidator.MACHINE_ID.equals(ctrlCell.blockId()))) {
                    controllerBlockMismatch = true;
                    conflictReason = firstNonNull(conflictReason, "controller_pos_block_mismatch");
                }
            }

            ControllerSample cs = safeControllers.get(controllerPos);
            if (cs != null && !controllerPos.equals(cs.controllerPos())) {
                conflictReason = firstNonNull(conflictReason, "controller_key_pos_mismatch");
                groups.add(new ControllerGroup(
                        controllerPos, 0, 0, null, null, memberList.size(), inSelection, false,
                        "controller_key_pos_mismatch"));
                continue;
            }
            if (cs == null || cs.status() == ControllerReadStatus.CHUNK_UNLOADED) {
                partialReason = firstNonNull(partialReason, "controller_chunk_unloaded");
                groups.add(new ControllerGroup(
                        controllerPos, 0, 0, null, null, memberList.size(), inSelection, false,
                        "controller_chunk_unloaded"));
                continue;
            }

            switch (cs.status()) {
                case BLOCK_ENTITY_MISSING -> {
                    conflictReason = firstNonNull(conflictReason, "controller_block_entity_missing");
                    groups.add(new ControllerGroup(
                            controllerPos, 0, 0, null, null, memberList.size(), inSelection, false,
                            firstNonNull(cs.note(), "controller_block_entity_missing")));
                }
                case TYPE_MISMATCH -> {
                    conflictReason = firstNonNull(conflictReason, "controller_type_mismatch");
                    groups.add(new ControllerGroup(
                            controllerPos, 0, 0, null, null, memberList.size(), inSelection, false,
                            firstNonNull(cs.note(), "controller_type_mismatch")));
                }
                case NOT_CONTROLLER -> {
                    conflictReason = firstNonNull(conflictReason, "controller_target_not_controller");
                    groups.add(new ControllerGroup(
                            controllerPos, 0, 0, null, null, memberList.size(), inSelection, false,
                            firstNonNull(cs.note(), "controller_target_not_controller")));
                }
                case NOT_READY -> {
                    partialReason = firstNonNull(partialReason, firstNonNull(cs.note(), "controller_not_ready"));
                    groups.add(new ControllerGroup(
                            controllerPos, 0, 0, null, null, memberList.size(), inSelection, false,
                            firstNonNull(cs.note(), "controller_not_ready")));
                }
                case OK -> {
                    if (!cs.ready() || cs.width() <= 0 || cs.height() <= 0 || cs.mainAxis() == null) {
                        partialReason = firstNonNull(partialReason, firstNonNull(cs.note(), "controller_not_ready"));
                        groups.add(new ControllerGroup(
                                controllerPos, cs.width(), cs.height(), cs.mainAxis(), null,
                                memberList.size(), inSelection, false,
                                firstNonNull(cs.note(), "controller_not_ready")));
                        continue;
                    }
                    BlockBox actualBounds;
                    try {
                        actualBounds = computeActualBounds(controllerPos, cs.width(), cs.height(), cs.mainAxis());
                    } catch (IllegalArgumentException ex) {
                        conflictReason = firstNonNull(conflictReason, "controller_bounds_overflow");
                        groups.add(new ControllerGroup(
                                controllerPos, cs.width(), cs.height(), cs.mainAxis(), null,
                                memberList.size(), inSelection, false,
                                "controller_bounds_overflow"));
                        continue;
                    }

                    boolean memberOutOfBounds = false;
                    for (BlockCoord mPos : memberList) {
                        if (!actualBounds.containsWorld(mPos)) {
                            memberOutOfBounds = true;
                            break;
                        }
                    }
                    if (memberOutOfBounds) {
                        conflictReason = firstNonNull(conflictReason, "member_outside_controller_bounds");
                        groups.add(new ControllerGroup(
                                controllerPos, cs.width(), cs.height(), cs.mainAxis(), actualBounds,
                                memberList.size(), inSelection, false,
                                "member_outside_controller_bounds"));
                        continue;
                    }

                    if (controllerBlockMismatch) {
                        groups.add(new ControllerGroup(
                                controllerPos, cs.width(), cs.height(), cs.mainAxis(), actualBounds,
                                memberList.size(), inSelection, false,
                                "controller_pos_block_mismatch"));
                        continue;
                    }

                    // Reverse-check readable cells inside (actualBounds ∩ targetBounds) without leaving
                    // the selection or treating unreadable cells as conflicts.
                    String coverageConflict = checkClaimedCoverage(
                            controllerPos, actualBounds, targetBounds, cellByPos, ownerByPos);
                    if (coverageConflict != null) {
                        conflictReason = firstNonNull(conflictReason, coverageConflict);
                        groups.add(new ControllerGroup(
                                controllerPos, cs.width(), cs.height(), cs.mainAxis(), actualBounds,
                                memberList.size(), inSelection, false,
                                coverageConflict));
                        continue;
                    }

                    groups.add(new ControllerGroup(
                            controllerPos, cs.width(), cs.height(), cs.mainAxis(), actualBounds,
                            memberList.size(), inSelection, true, cs.note()));
                }
            }
        }

        if (conflictReason != null) {
            return new ControllerObservation(ObservationStatus.CONFLICT, normalizedSource, groups, conflictReason);
        }
        if (partialReason != null) {
            return new ControllerObservation(ObservationStatus.PARTIAL, normalizedSource, groups, partialReason);
        }
        return ControllerObservation.available(normalizedSource, groups);
    }

    private static String checkClaimedCoverage(
            BlockCoord controllerPos,
            BlockBox actualBounds,
            BlockBox targetBounds,
            Map<BlockCoord, CellSample> cellByPos,
            Map<BlockCoord, BlockCoord> ownerByPos
    ) {
        int ixMin = Math.max(actualBounds.origin().x(), targetBounds.origin().x());
        int ixMax = Math.min(actualBounds.max().x(), targetBounds.max().x());
        int iyMin = Math.max(actualBounds.origin().y(), targetBounds.origin().y());
        int iyMax = Math.min(actualBounds.max().y(), targetBounds.max().y());
        int izMin = Math.max(actualBounds.origin().z(), targetBounds.origin().z());
        int izMax = Math.min(actualBounds.max().z(), targetBounds.max().z());

        if (ixMin > ixMax || iyMin > iyMax || izMin > izMax) {
            return null;
        }
        for (int y = iyMin; y <= iyMax; y++) {
            for (int z = izMin; z <= izMax; z++) {
                for (int x = ixMin; x <= ixMax; x++) {
                    BlockCoord pos = new BlockCoord(x, y, z);
                    CellSample cell = cellByPos.get(pos);
                    if (cell == null || cell.isUnreadable()) {
                        continue;
                    }
                    if (cell.readState() != CellSample.ReadState.BLOCK
                            || !FluidTankValidator.MACHINE_ID.equals(cell.blockId())) {
                        return "controller_bounds_block_conflict";
                    }
                    BlockCoord actualOwner = ownerByPos.get(pos);
                    if (actualOwner != null && !actualOwner.equals(controllerPos)) {
                        return "controller_bounds_owner_conflict";
                    }
                }
            }
        }
        return null;
    }

    private static String firstNonNull(String existing, String candidate) {
        return existing != null ? existing : candidate;
    }
}
