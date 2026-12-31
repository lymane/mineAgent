package dev.mineagent.bridge;

import dev.mineagent.bridge.multiblock.BlockCoord;
import dev.mineagent.bridge.multiblock.CaptureBounds;
import dev.mineagent.bridge.multiblock.CellSample;
import dev.mineagent.bridge.multiblock.ControllerObservation;
import dev.mineagent.bridge.multiblock.FluidTankValidator;
import dev.mineagent.bridge.multiblock.SnapshotAssembler;
import dev.mineagent.bridge.multiblock.StructureSnapshot;
import net.minecraft.core.BlockPos;
import net.minecraft.core.registries.BuiltInRegistries;
import net.minecraft.server.MinecraftServer;
import net.minecraft.server.level.ServerLevel;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.world.level.block.state.BlockState;
import net.minecraft.world.level.block.state.properties.Property;
import net.minecraft.world.level.border.WorldBorder;
import net.minecraft.world.level.chunk.LevelChunk;
import net.minecraft.world.level.storage.LevelResource;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.Objects;
import java.util.UUID;
import java.util.function.Function;

/**
 * Read-only integrated server capture shell producing immutable {@link StructureSnapshot} values.
 *
 * <p>Never force-loads chunks, never reads block entities or entities, never retains or crosses
 * thread boundaries with {@code Level}, {@code LevelChunk}, {@code BlockState}, or
 * {@code BlockEntity} references, and discards results on timeout, LAN publish, dimension change,
 * or world session change.
 */
public final class StructureCapture {
    public static final long DEFAULT_TIMEOUT_MS = 5_000L;

    private StructureCapture() {}

    /**
     * Captures a 3x4x3 fluid tank selection in the player's current dimension using default timeout,
     * including synchronous read-only Create controller observations.
     */
    public static StructureSnapshot captureFluidTank(
            String dimension,
            BlockCoord from,
            BlockCoord to,
            String playerName
    ) {
        return captureFluidTank(dimension, from, to, playerName, DEFAULT_TIMEOUT_MS);
    }

    /**
     * Captures a 3x4x3 fluid tank selection on the integrated server thread with synchronous
     * read-only Create controller observations.
     */
    public static StructureSnapshot captureFluidTank(
            String dimension,
            BlockCoord from,
            BlockCoord to,
            String playerName,
            long timeoutMs
    ) {
        return captureInternal(
                dimension, from, to, FluidTankValidator.EXPECTED_SIZE, playerName, timeoutMs, true);
    }

    /**
     * Captures a fixed {@code [3,4,3]} (36-block) selection in the player's current dimension
     * using default timeout without machine controller observation.
     */
    public static StructureSnapshot capture(
            String dimension,
            BlockCoord from,
            BlockCoord to,
            BlockCoord expectedSize,
            String playerName
    ) {
        return capture(dimension, from, to, expectedSize, playerName, DEFAULT_TIMEOUT_MS);
    }

    /**
     * Captures a fixed {@code [3,4,3]} (36-block) selection on the integrated server thread with
     * pre-dispatch size/volume limits, session baseline checks, and timeout guards.
     */
    public static StructureSnapshot capture(
            String dimension,
            BlockCoord from,
            BlockCoord to,
            BlockCoord expectedSize,
            String playerName,
            long timeoutMs
    ) {
        return captureInternal(dimension, from, to, expectedSize, playerName, timeoutMs, false);
    }

    private static StructureSnapshot captureInternal(
            String dimension,
            BlockCoord from,
            BlockCoord to,
            BlockCoord expectedSize,
            String playerName,
            long timeoutMs,
            boolean observeFluidTanks
    ) {
        if (dimension == null || dimension.isBlank()) {
            throw new IllegalArgumentException("dimension must be non-blank");
        }
        String requestedDim = dimension.trim();
        Objects.requireNonNull(from, "from");
        Objects.requireNonNull(to, "to");
        Objects.requireNonNull(expectedSize, "expectedSize");
        if (timeoutMs <= 0L) {
            throw new IllegalArgumentException("timeoutMs must be positive: " + timeoutMs);
        }

        // Fast-fail phase-one [3,4,3] size, volume, and overflow checks before scheduling onto the server thread.
        CaptureBounds.validatePreDispatch(from, to, expectedSize, FluidTankValidator.EXPECTED_SIZE);

        return SnapshotAssembler.executeGuarded(
                requestedDim,
                timeoutMs,
                System::nanoTime,
                GameBridge::onServer,
                GameBridge::worldSessionId,
                StructureCapture::isStillPrivateSingleplayer,
                () -> captureOnServer(requestedDim, from, to, expectedSize, playerName, observeFluidTanks)
        );
    }

    private static boolean isStillPrivateSingleplayer() {
        try {
            return GameBridge.running() && !GameBridge.server().isPublished();
        } catch (IllegalStateException ex) {
            return false;
        }
    }

    private static StructureSnapshot captureOnServer(
            String requestedDim,
            BlockCoord from,
            BlockCoord to,
            BlockCoord expectedSize,
            String playerName,
            boolean observeFluidTanks
    ) {
        MinecraftServer server = GameBridge.server();
        assertPrivateSingleplayer(server);

        String sessionId = GameBridge.worldSessionId();
        if (sessionId == null || sessionId.isBlank()) {
            throw new IllegalStateException("world session is unavailable");
        }

        ServerPlayer player = GameBridge.player(playerName);
        ServerLevel level = player.serverLevel();
        String playerDim = level.dimension().location().toString();
        if (!requestedDim.equals(playerDim)) {
            throw new IllegalArgumentException(
                    "dimension_mismatch: requested '" + requestedDim
                            + "' does not match current dimension '" + playerDim + "'");
        }

        CaptureBounds plan = CaptureBounds.plan(
                from, to, expectedSize, level.getMinBuildHeight(), level.getMaxBuildHeight());

        WorldBorder border = level.getWorldBorder();
        for (BlockCoord corner : plan.horizontalCorners()) {
            if (!border.isWithinBounds(new BlockPos(corner.x(), corner.y(), corner.z()))) {
                throw new IllegalArgumentException(
                        "outside_world_border: selection corner " + corner + " exceeds world border");
            }
        }

        // Read-only chunk lookup: getChunkNow never generates or loads missing chunks.
        Map<CaptureBounds.ChunkKey, LevelChunk> loadedChunks = new HashMap<>(plan.chunks().size() * 2);
        for (CaptureBounds.ChunkKey key : plan.chunks()) {
            LevelChunk chunk = level.getChunkSource().getChunkNow(key.cx(), key.cz());
            if (chunk != null) {
                loadedChunks.put(key, chunk);
            }
        }

        String snapshotId = "snap_" + UUID.randomUUID().toString().replace("-", "").substring(0, 12);
        String worldId = computeWorldKey(server);
        int dataRevision = GameBridge.dataRevision();
        long sampledAt = System.currentTimeMillis();
        SnapshotAssembler.SnapshotMeta meta = new SnapshotAssembler.SnapshotMeta(
                snapshotId, worldId, sessionId, requestedDim, dataRevision, sampledAt);

        BlockPos.MutableBlockPos cursor = new BlockPos.MutableBlockPos();
        Function<java.util.List<CellSample>, ControllerObservation> controllerObserver = observeFluidTanks
                ? cells -> MultiblockSupport.observeFluidTanks(level, plan.box(), cells)
                : null;
        StructureSnapshot snapshot = SnapshotAssembler.assemble(meta, plan.box(), worldPos -> {
            LevelChunk chunk = loadedChunks.get(CaptureBounds.ChunkKey.ofBlock(worldPos));
            if (chunk == null) {
                return new SnapshotAssembler.UnloadedReading(CellSample.DEFAULT_UNREADABLE_REASON);
            }
            cursor.set(worldPos.x(), worldPos.y(), worldPos.z());
            BlockState state = chunk.getBlockState(cursor);
            String blockId = String.valueOf(BuiltInRegistries.BLOCK.getKey(state.getBlock()));
            if (state.isAir()) {
                return new SnapshotAssembler.AirReading(blockId);
            }
            String displayName = state.getBlock().getName().getString();
            Map<String, String> rawProps = extractRawProperties(state);
            return new SnapshotAssembler.BlockReading(blockId, displayName, rawProps);
        }, controllerObserver);

        // Re-verify singleplayer, session, and dimension before leaving the server thread.
        assertPrivateSingleplayer(server);
        if (!Objects.equals(sessionId, GameBridge.worldSessionId())) {
            throw new IllegalStateException("world session changed during structure capture; aborting");
        }
        String postDim = player.level().dimension().location().toString();
        if (!requestedDim.equals(postDim)) {
            throw new IllegalStateException("dimension changed during structure capture; aborting");
        }
        return snapshot;
    }

    private static void assertPrivateSingleplayer(MinecraftServer server) {
        if (server.isPublished()) {
            throw new IllegalStateException(
                    "world is open to LAN; MineAgent structure capture is disabled outside private singleplayer");
        }
    }

    private static Map<String, String> extractRawProperties(BlockState state) {
        Map<Property<?>, Comparable<?>> values = state.getValues();
        if (values.isEmpty()) {
            return Map.of();
        }
        Map<String, String> raw = new LinkedHashMap<>(values.size());
        for (Map.Entry<Property<?>, Comparable<?>> entry : values.entrySet()) {
            Property<?> prop = entry.getKey();
            raw.put(prop.getName(), formatPropertyValue(prop, entry.getValue()));
        }
        return raw;
    }

    @SuppressWarnings("unchecked")
    private static <T extends Comparable<T>> String formatPropertyValue(Property<T> prop, Comparable<?> value) {
        return prop.getName((T) value);
    }

    private static String computeWorldKey(MinecraftServer server) {
        try {
            String folderName = server.getWorldPath(LevelResource.ROOT).normalize().getFileName().toString();
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            byte[] digest = md.digest(folderName.getBytes(StandardCharsets.UTF_8));
            StringBuilder hex = new StringBuilder(18);
            hex.append("world_");
            for (int i = 0; i < 6; i++) {
                hex.append(String.format("%02x", digest[i]));
            }
            return hex.toString();
        } catch (NoSuchAlgorithmException | RuntimeException ex) {
            return "world_unknown";
        }
    }
}
