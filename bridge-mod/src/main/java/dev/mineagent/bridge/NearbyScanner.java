package dev.mineagent.bridge;

import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonNull;
import com.google.gson.JsonObject;
import net.minecraft.core.BlockPos;
import net.minecraft.core.Direction;
import net.minecraft.core.registries.BuiltInRegistries;
import net.minecraft.server.MinecraftServer;
import net.minecraft.server.level.ServerLevel;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.world.Container;
import net.minecraft.world.level.block.ChestBlock;
import net.minecraft.world.level.block.entity.AbstractFurnaceBlockEntity;
import net.minecraft.world.level.block.entity.BarrelBlockEntity;
import net.minecraft.world.level.block.entity.BlockEntity;
import net.minecraft.world.level.block.entity.BrewingStandBlockEntity;
import net.minecraft.world.level.block.entity.ChestBlockEntity;
import net.minecraft.world.level.block.entity.DispenserBlockEntity;
import net.minecraft.world.level.block.entity.DropperBlockEntity;
import net.minecraft.world.level.block.entity.HopperBlockEntity;
import net.minecraft.world.level.block.entity.ShulkerBoxBlockEntity;
import net.minecraft.world.level.block.state.BlockState;
import net.minecraft.world.level.block.state.properties.ChestType;
import net.minecraft.world.level.chunk.LevelChunk;
import net.minecraft.world.phys.Vec3;
import net.neoforged.neoforge.capabilities.Capabilities;

import java.time.Instant;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.regex.Pattern;

/**
 * Budgeted read-only nearby container scanner for MineAgent M6.1 & M6.2.
 * Never force-loads chunks; slices main-thread work at 16 candidates or 2ms per slice.
 */
public final class NearbyScanner {
    static final int MAX_CHUNKS_PER_BATCH = 64;
    static final int MAX_CANDIDATES_PER_BATCH = 256;
    static final int MAX_CANDIDATES_PER_SLICE = 16;
    static final long MAX_SLICE_NANOS = 2_000_000L; // 2 ms
    static final long SLICE_YIELD_MS = 50L;
    static final long CURSOR_TTL_MS = 30_000L;
    static final int PROXY_SLOT_THRESHOLD = 256;

    static final Pattern MACHINE_ID_PATTERN = Pattern.compile(
            "furnace|smelter|crusher|pulverizer|macerator|press|assembler|inscriber|infuser|enricher|compressor|centrifuge|alloy|machine|generator|reactor",
            Pattern.CASE_INSENSITIVE);
    static final Pattern PROXY_ID_PATTERN = Pattern.compile(
            "controller|storage_link|drawer_controller|network_receiver|me_interface|me_drive|me_chest|external_storage|storage_bus",
            Pattern.CASE_INSENSITIVE);
    static final Pattern STORAGE_CONTAINER_ID_PATTERN = Pattern.compile(
            "(?:^|:)(?:.*backpack.*|.*chest.*|.*barrel.*|.*shulker.*|.*crate.*|.*drawer.*)$",
            Pattern.CASE_INSENSITIVE);

    private static final ConcurrentHashMap<String, Continuation> CONTINUATIONS = new ConcurrentHashMap<>();

    private record ChunkCoord(int x, int z) {}

    private record CandidateRef(BlockPos pos, String expectedBlockId) {}

    private record ScanBounds(
            String dimension,
            int originX, int originY, int originZ,
            int minX, int maxX,
            int minY, int maxY,
            int minZ, int maxZ
    ) {
        boolean contains(BlockPos p) {
            return p.getX() >= minX && p.getX() <= maxX
                    && p.getY() >= minY && p.getY() <= maxY
                    && p.getZ() >= minZ && p.getZ() <= maxZ;
        }

        String key() {
            return dimension + ":" + minX + "," + minY + "," + minZ + ".." + maxX + "," + maxY + "," + maxZ;
        }
    }

    private record Continuation(
            String sessionId,
            int dataRevision,
            ScanBounds bounds,
            String itemIdFilter,
            String componentsKeyFilter,
            List<ChunkCoord> remainingChunks,
            List<CandidateRef> pendingCandidates,
            Set<String> seenCanonicalIds,
            long expiresAtMs
    ) {}

    private record RawSnapshot(
            String sourceId,
            String category,
            String blockId,
            String blockName,
            String kind,
            List<BlockPos> positions,
            double distance,
            String direction,
            int totalSlots,
            int occupiedSlots,
            boolean partial,
            boolean crossesBoundary,
            boolean hasUnverifiedDistinctViews,
            String exclusionReason,
            Map<String, JsonObject> items,
            List<String> warnings
    ) {}

    private NearbyScanner() {}

    public static void clearContinuations() {
        CONTINUATIONS.clear();
    }

    private static void evictExpiredContinuations() {
        long now = System.currentTimeMillis();
        CONTINUATIONS.entrySet().removeIf(e -> now >= e.getValue().expiresAtMs());
    }

    public static JsonObject scanNearby(JsonObject args) {
        evictExpiredContinuations();

        String playerName = Json.str(args, "player", null);
        int radiusXZ = clamp(Json.i(args, "radiusXZ", 16), 1, 32);
        int radiusY = clamp(Json.i(args, "radiusY", 8), 1, 16);
        String itemIdFilter = normalizeFilter(Json.str(args, "itemId", null));
        String componentsKeyFilter = normalizeFilter(Json.str(args, "componentsKey", null));
        String cursor = normalizeFilter(Json.str(args, "cursor", null));
        int page = Math.max(0, Json.i(args, "page", 0));
        int limit = clamp(Json.i(args, "limit", 20), 1, MAX_CANDIDATES_PER_BATCH);

        String startedAt = Instant.now().toString();
        long startNanos = System.nanoTime();

        // Phase 1: Validate singleplayer session & discover chunks/candidates on server thread (never force-load).
        final class DiscoveryState {
            String sessionId;
            int dataRevision;
            ScanBounds bounds;
            Vec3 eyePos;
            int requestedChunks;
            int loadedChunks;
            int unloadedChunks;
            Set<String> unloadedDirections = new LinkedHashSet<>();
            List<ChunkCoord> remainingChunks = new ArrayList<>();
            List<CandidateRef> candidates = new ArrayList<>();
            List<CandidateRef> overflowCandidates = new ArrayList<>();
            Set<String> priorCanonicalIds = new HashSet<>();
        }

        DiscoveryState disc = GameBridge.onServer(() -> {
            MinecraftServer server = GameBridge.server();
            assertPrivateSingleplayer(server);
            ServerPlayer player = GameBridge.player(playerName);
            ServerLevel level = player.serverLevel();
            String dim = level.dimension().location().toString();
            String sessionId = GameBridge.worldSessionId();
            int dataRev = GameBridge.dataRevision();

            DiscoveryState d = new DiscoveryState();
            d.sessionId = sessionId;
            d.dataRevision = dataRev;
            d.eyePos = player.getEyePosition();

            List<ChunkCoord> chunksToScan;
            List<CandidateRef> seedCandidates = new ArrayList<>();

            if (cursor != null) {
                Continuation cont = CONTINUATIONS.remove(cursor);
                if (cont == null || System.currentTimeMillis() >= cont.expiresAtMs()) {
                    throw new IllegalStateException("scan cursor expired or invalid; restart scan");
                }
                if (!cont.sessionId().equals(sessionId)
                        || cont.dataRevision() != dataRev
                        || !cont.bounds().dimension().equals(dim)
                        || !equalsNullable(cont.itemIdFilter(), itemIdFilter)
                        || !equalsNullable(cont.componentsKeyFilter(), componentsKeyFilter)) {
                    throw new IllegalStateException("scan cursor no longer matches active world/session/query; restart scan");
                }
                d.bounds = cont.bounds();
                chunksToScan = new ArrayList<>(cont.remainingChunks());
                seedCandidates.addAll(cont.pendingCandidates());
                d.priorCanonicalIds.addAll(cont.seenCanonicalIds());
            } else {
                BlockPos origin = player.blockPosition();
                d.bounds = new ScanBounds(
                        dim,
                        origin.getX(), origin.getY(), origin.getZ(),
                        origin.getX() - radiusXZ, origin.getX() + radiusXZ,
                        origin.getY() - radiusY, origin.getY() + radiusY,
                        origin.getZ() - radiusXZ, origin.getZ() + radiusXZ
                );
                int minCX = d.bounds.minX() >> 4;
                int maxCX = d.bounds.maxX() >> 4;
                int minCZ = d.bounds.minZ() >> 4;
                int maxCZ = d.bounds.maxZ() >> 4;
                int playerCX = origin.getX() >> 4;
                int playerCZ = origin.getZ() >> 4;

                chunksToScan = new ArrayList<>();
                for (int cx = minCX; cx <= maxCX; cx++) {
                    for (int cz = minCZ; cz <= maxCZ; cz++) {
                        chunksToScan.add(new ChunkCoord(cx, cz));
                    }
                }
                chunksToScan.sort(Comparator
                        .comparingInt((ChunkCoord c) -> (c.x - playerCX) * (c.x - playerCX) + (c.z - playerCZ) * (c.z - playerCZ))
                        .thenComparingInt(c -> c.x)
                        .thenComparingInt(c -> c.z));
            }

            int chunkBudget = MAX_CHUNKS_PER_BATCH;

            for (CandidateRef ref : seedCandidates) {
                if (d.candidates.size() < MAX_CANDIDATES_PER_BATCH) d.candidates.add(ref);
                else d.overflowCandidates.add(ref);
            }

            int idx = 0;
            while (idx < chunksToScan.size() && idx < chunkBudget && d.candidates.size() < MAX_CANDIDATES_PER_BATCH) {
                ChunkCoord cc = chunksToScan.get(idx++);
                LevelChunk chunk = level.getChunkSource().getChunkNow(cc.x(), cc.z());
                if (chunk == null) {
                    d.unloadedChunks++;
                    int centerX = (cc.x() << 4) + 8;
                    int centerZ = (cc.z() << 4) + 8;
                    d.unloadedDirections.add(computeDirection(d.bounds.originX(), d.bounds.originY(), d.bounds.originZ(),
                            centerX, d.bounds.originY(), centerZ));
                    continue;
                }
                d.loadedChunks++;
                for (BlockEntity be : chunk.getBlockEntities().values()) {
                    BlockPos pos = be.getBlockPos();
                    if (!d.bounds.contains(pos)) continue;
                    String blockId = String.valueOf(BuiltInRegistries.BLOCK.getKey(be.getBlockState().getBlock()));
                    CandidateRef ref = new CandidateRef(pos.immutable(), blockId);
                    if (d.candidates.size() < MAX_CANDIDATES_PER_BATCH) d.candidates.add(ref);
                    else d.overflowCandidates.add(ref);
                }
            }

            d.requestedChunks = idx;
            while (idx < chunksToScan.size()) {
                d.remainingChunks.add(chunksToScan.get(idx++));
            }
            return d;
        }, 10000);

        // Phase 2: Time-sliced snapshotting on integrated server thread (max 16 candidates or 2ms per slice).
        List<RawSnapshot> collected = new ArrayList<>();
        List<JsonObject> skippedSources = new ArrayList<>();
        List<String> warnings = new ArrayList<>();
        Set<String> seenCanonicalIds = new HashSet<>(disc.priorCanonicalIds);
        int[] sliceCount = { 0 };
        double[] maxSliceMs = { 0.0 };
        int[] cursorIdx = { 0 };
        int[] skippedCount = { 0 };

        while (cursorIdx[0] < disc.candidates.size()) {
            long sliceStart = System.nanoTime();
            int processed = 0;

            GameBridge.onServer(() -> {
                MinecraftServer server = GameBridge.server();
                assertActiveSession(server, disc.sessionId);
                ServerPlayer player = GameBridge.player(playerName);
                ServerLevel level = player.serverLevel();
                if (!level.dimension().location().toString().equals(disc.bounds.dimension())) {
                    throw new IllegalStateException("dimension changed during nearby scan; restart scan");
                }

                int localProcessed = 0;
                long localStart = System.nanoTime();
                while (cursorIdx[0] < disc.candidates.size()
                        && localProcessed < MAX_CANDIDATES_PER_SLICE
                        && (localProcessed == 0 || (System.nanoTime() - localStart) < MAX_SLICE_NANOS)) {
                    CandidateRef ref = disc.candidates.get(cursorIdx[0]++);
                    localProcessed++;

                    BlockPos pos = ref.pos();
                    if (!level.isLoaded(pos)) {
                        skippedCount[0]++;
                        skippedSources.add(skipEntry(pos, ref.expectedBlockId(), "chunk_unloaded_during_scan"));
                        continue;
                    }
                    BlockState state = level.getBlockState(pos);
                    String currentBlockId = String.valueOf(BuiltInRegistries.BLOCK.getKey(state.getBlock()));
                    if (!currentBlockId.equals(ref.expectedBlockId())) {
                        skippedCount[0]++;
                        skippedSources.add(skipEntry(pos, currentBlockId, "block_replaced_during_scan"));
                        continue;
                    }
                    BlockEntity be = level.getBlockEntity(pos);
                    if (be == null || be.isRemoved()) {
                        skippedCount[0]++;
                        skippedSources.add(skipEntry(pos, currentBlockId, "block_removed_during_scan"));
                        continue;
                    }

                    readCandidateSnapshot(level, disc.bounds, disc.eyePos, pos, state, be, currentBlockId,
                            seenCanonicalIds, collected, skippedSources, skippedCount, warnings);
                }
                return null;
            }, 10000);

            sliceCount[0]++;
            double sliceMs = (System.nanoTime() - sliceStart) / 1_000_000.0;
            if (sliceMs > maxSliceMs[0]) maxSliceMs[0] = sliceMs;

            if (cursorIdx[0] < disc.candidates.size()) {
                try {
                    Thread.sleep(SLICE_YIELD_MS);
                } catch (InterruptedException ie) {
                    Thread.currentThread().interrupt();
                    throw new IllegalStateException("interrupted during nearby scan");
                }
            }
        }

        // Final boundary re-check before returning results.
        GameBridge.onServer(() -> {
            assertActiveSession(GameBridge.server(), disc.sessionId);
            return null;
        }, 5000);

        boolean hasMoreBatches = !disc.remainingChunks.isEmpty() || !disc.overflowCandidates.isEmpty();
        String nextCursor = null;
        if (hasMoreBatches) {
            nextCursor = "scan_" + UUID.randomUUID().toString().replace("-", "").substring(0, 12);
            CONTINUATIONS.put(nextCursor, new Continuation(
                    disc.sessionId,
                    disc.dataRevision,
                    disc.bounds,
                    itemIdFilter,
                    componentsKeyFilter,
                    disc.remainingChunks,
                    disc.overflowCandidates,
                    new HashSet<>(seenCanonicalIds),
                    System.currentTimeMillis() + CURSOR_TTL_MS
            ));
        }

        // Phase 3: Off-thread filtering, sorting, aggregation, and pagination.
        List<RawSnapshot> storageSources = new ArrayList<>();
        List<RawSnapshot> machineSources = new ArrayList<>();
        List<RawSnapshot> proxySources = new ArrayList<>();
        Map<String, JsonObject> aggregatedItems = new LinkedHashMap<>();

        for (RawSnapshot snap : collected) {
            Map<String, JsonObject> filtered = filterItems(snap.items(), itemIdFilter, componentsKeyFilter);
            if ((itemIdFilter != null || componentsKeyFilter != null) && filtered.isEmpty()) {
                continue;
            }
            RawSnapshot viewSnap = new RawSnapshot(
                    snap.sourceId(), snap.category(), snap.blockId(), snap.blockName(), snap.kind(),
                    snap.positions(), snap.distance(), snap.direction(), snap.totalSlots(), snap.occupiedSlots(),
                    snap.partial(), snap.crossesBoundary(), snap.hasUnverifiedDistinctViews(),
                    snap.exclusionReason(), filtered, snap.warnings()
            );
            switch (snap.category()) {
                case "machine" -> machineSources.add(viewSnap);
                case "proxy_controller" -> proxySources.add(viewSnap);
                default -> {
                    storageSources.add(viewSnap);
                    for (Map.Entry<String, JsonObject> e : filtered.entrySet()) {
                        mergeAggregatedItem(aggregatedItems, e.getKey(), e.getValue());
                    }
                }
            }
        }

        Comparator<RawSnapshot> sorter = Comparator
                .comparingDouble(RawSnapshot::distance)
                .thenComparing(s -> s.positions().get(0), BlockInspector::comparePos);
        storageSources.sort(sorter);
        machineSources.sort(sorter);
        proxySources.sort(sorter);

        int totalSources = storageSources.size();
        int fromIdx = Math.min(page * limit, totalSources);
        int toIdx = Math.min(fromIdx + limit, totalSources);
        List<RawSnapshot> pageSlice = storageSources.subList(fromIdx, toIdx);
        boolean hasMorePages = toIdx < totalSources;

        String completedAt = Instant.now().toString();
        double totalMs = Math.round(((System.nanoTime() - startNanos) / 1_000_000.0) * 100.0) / 100.0;
        double roundedMaxSlice = Math.round(maxSliceMs[0] * 100.0) / 100.0;

        JsonObject out = Json.obj();
        JsonArray itemsArr = Json.arr();
        for (JsonObject it : aggregatedItems.values()) itemsArr.add(it);
        out.add("items", itemsArr);

        JsonObject boundsObj = Json.obj();
        boundsObj.addProperty("dimension", disc.bounds.dimension());
        boundsObj.add("origin", BlockInspector.posJson(disc.bounds.originX(), disc.bounds.originY(), disc.bounds.originZ()));
        boundsObj.addProperty("minX", disc.bounds.minX());
        boundsObj.addProperty("maxX", disc.bounds.maxX());
        boundsObj.addProperty("minY", disc.bounds.minY());
        boundsObj.addProperty("maxY", disc.bounds.maxY());
        boundsObj.addProperty("minZ", disc.bounds.minZ());
        boundsObj.addProperty("maxZ", disc.bounds.maxZ());
        out.add("bounds", boundsObj);

        JsonObject coverage = Json.obj();
        coverage.addProperty("requestedChunks", disc.requestedChunks);
        coverage.addProperty("loadedChunks", disc.loadedChunks);
        coverage.addProperty("unloadedChunks", disc.unloadedChunks);
        JsonArray unloadDirs = Json.arr();
        for (String dir : disc.unloadedDirections) unloadDirs.add(dir);
        coverage.add("unloadedDirections", unloadDirs);
        coverage.addProperty("scannedCandidates", cursorIdx[0]);
        coverage.addProperty("skippedCandidates", skippedCount[0]);
        JsonArray skipArr = Json.arr();
        for (JsonObject s : skippedSources) skipArr.add(s);
        coverage.add("skippedSources", skipArr);
        coverage.addProperty("truncated", hasMoreBatches);
        coverage.addProperty("completeWithinScope", disc.unloadedChunks == 0 && skippedCount[0] == 0 && !hasMoreBatches);
        JsonObject window = Json.obj();
        window.addProperty("startedAt", startedAt);
        window.addProperty("completedAt", completedAt);
        coverage.add("samplingWindow", window);
        JsonObject stats = Json.obj();
        stats.addProperty("slices", sliceCount[0]);
        stats.addProperty("maxSliceMs", roundedMaxSlice);
        stats.addProperty("totalMs", totalMs);
        coverage.add("stats", stats);
        out.add("coverage", coverage);

        out.add("sources", sourcesToJson(pageSlice));
        out.add("machineSources", sourcesToJson(machineSources));
        out.add("proxySources", sourcesToJson(proxySources));

        JsonObject pagination = Json.obj();
        pagination.addProperty("page", page);
        pagination.addProperty("pageSize", limit);
        pagination.addProperty("totalSources", totalSources);
        pagination.addProperty("hasMorePages", hasMorePages);
        out.add("pagination", pagination);

        if (nextCursor != null) out.addProperty("scanCursor", nextCursor);
        else out.add("scanCursor", JsonNull.INSTANCE);
        out.addProperty("hasMoreBatches", hasMoreBatches);

        JsonArray warnArr = Json.arr();
        for (String w : warnings) warnArr.add(w);
        out.add("warnings", warnArr);
        return out;
    }

    private static void readCandidateSnapshot(
            ServerLevel level,
            ScanBounds bounds,
            Vec3 eyePos,
            BlockPos pos,
            BlockState state,
            BlockEntity be,
            String blockId,
            Set<String> seenCanonicalIds,
            List<RawSnapshot> collected,
            List<JsonObject> skippedSources,
            int[] skippedCount,
            List<String> warnings
    ) {
        String blockName = state.getBlock().getName().getString();
        boolean isDoubleChest = state.getBlock() instanceof ChestBlock
                && state.hasProperty(ChestBlock.TYPE)
                && state.getValue(ChestBlock.TYPE) != ChestType.SINGLE;

        if (isDoubleChest) {
            Direction partnerDir = ChestBlock.getConnectedDirection(state);
            BlockPos partnerPos = pos.relative(partnerDir);
            BlockPos first = BlockInspector.comparePos(pos, partnerPos) <= 0 ? pos : partnerPos;
            BlockPos second = first.equals(pos) ? partnerPos : pos;
            String canonicalId = "double_chest:" + bounds.dimension() + ":"
                    + first.getX() + "," + first.getY() + "," + first.getZ() + "|"
                    + second.getX() + "," + second.getY() + "," + second.getZ();
            if (!seenCanonicalIds.add(canonicalId)) {
                return; // already counted via the other half
            }

            boolean crossesBoundary = !bounds.contains(partnerPos);
            boolean partial = false;
            int totalSlots = 0;
            int occupiedSlots = 0;
            Map<String, JsonObject> agg = new LinkedHashMap<>();
            List<String> localWarnings = new ArrayList<>();
            int validHalves = 0;

            BlockPos[] halves = { first, second };
            for (BlockPos hp : halves) {
                if (!level.isLoaded(hp)) {
                    partial = true;
                    localWarnings.add("Double chest half at " + hp.getX() + "," + hp.getY() + "," + hp.getZ() + " is unloaded.");
                    continue;
                }
                BlockEntity hbe = level.getBlockEntity(hp);
                if (!(hbe instanceof ChestBlockEntity cbe)) {
                    partial = true;
                    continue;
                }
                String hSkip = BlockInspector.checkContainerSafety(level, cbe);
                if (hSkip != null) {
                    partial = true;
                    skippedCount[0]++;
                    skippedSources.add(skipEntry(hp, blockId, hSkip));
                    localWarnings.add("Double chest half skipped: " + hSkip);
                    continue;
                }
                validHalves++;
                int sz = cbe.getContainerSize();
                totalSlots += sz;
                for (int s = 0; s < sz; s++) {
                    var st = cbe.getItem(s);
                    if (st != null && !st.isEmpty()) {
                        occupiedSlots++;
                        BlockInspector.accumulateItem(agg, st);
                    }
                }
            }
            if (validHalves == 0) {
                return;
            }
            double dist = Math.min(
                    distToBlock(eyePos, first),
                    distToBlock(eyePos, second));
            String dir = computeDirection(bounds.originX(), bounds.originY(), bounds.originZ(),
                    first.getX(), first.getY(), first.getZ());
            collected.add(new RawSnapshot(
                    canonicalId, "storage", blockId, blockName, "double_chest",
                    List.of(first.immutable(), second.immutable()),
                    dist, dir, totalSlots, occupiedSlots, partial, crossesBoundary,
                    false, null, agg, localWarnings));
            warnings.addAll(localWarnings);
            return;
        }

        String skipReason = BlockInspector.checkContainerSafety(level, be);
        if (skipReason != null) {
            skippedCount[0]++;
            skippedSources.add(skipEntry(pos, blockId, skipReason));
            return;
        }

        JsonArray itemViews = Json.arr();
        List<String> localWarnings = new ArrayList<>();
        BlockInspector.readItemCapabilities(level, pos, be, itemViews, localWarnings);
        if (itemViews.size() == 0) {
            return; // not a readable item container
        }

        JsonObject primaryView = itemViews.get(0).getAsJsonObject();
        int totalSlots = Json.i(primaryView, "totalSlots", 0);
        int occupiedSlots = Json.i(primaryView, "occupiedSlots", 0);
        boolean hasUnverifiedDistinct = itemViews.size() > 1;
        if (hasUnverifiedDistinct) {
            warnings.add("Multiple unverified distinct item views at " + pos.getX() + "," + pos.getY() + "," + pos.getZ()
                    + "; only the primary view is included in storage totals.");
        }

        boolean hasFluid = false;
        boolean hasEnergy = false;
        try {
            hasFluid = level.getCapability(Capabilities.FluidHandler.BLOCK, pos, null) != null;
            hasEnergy = level.getCapability(Capabilities.EnergyStorage.BLOCK, pos, null) != null;
        } catch (Throwable ignored) {
            // keep defaults
        }

        String category = classifyCategory(blockId, be, totalSlots, hasFluid, hasEnergy);
        String exclusionReason = "proxy_controller".equals(category) ? "suspected_proxy_controller" : null;
        String kind = classifyKind(blockId, be);

        Map<String, JsonObject> agg = new LinkedHashMap<>();
        JsonArray itemsArr = primaryView.getAsJsonArray("items");
        if (itemsArr != null) {
            for (JsonElement el : itemsArr) {
                JsonObject obj = el.getAsJsonObject();
                String iid = Json.str(obj, "itemId", null);
                if (iid == null) continue;
                String ck = Json.str(obj, "componentsKey", null);
                String key = ck == null ? iid : iid + "#" + ck;
                agg.put(key, obj.deepCopy());
            }
        }

        String sourceId = kind + ":" + bounds.dimension() + ":" + pos.getX() + "," + pos.getY() + "," + pos.getZ();
        if (!seenCanonicalIds.add(sourceId)) return;

        double dist = distToBlock(eyePos, pos);
        String dir = computeDirection(bounds.originX(), bounds.originY(), bounds.originZ(),
                pos.getX(), pos.getY(), pos.getZ());
        collected.add(new RawSnapshot(
                sourceId, category, blockId, blockName, kind,
                List.of(pos.immutable()),
                dist, dir, totalSlots, occupiedSlots, false, false,
                hasUnverifiedDistinct, exclusionReason, agg, localWarnings));
    }

    static String classifyCategory(
            String blockId, BlockEntity be, int totalSlots, boolean hasFluid, boolean hasEnergy
    ) {
        String safeId = blockId == null ? "" : blockId;
        if (PROXY_ID_PATTERN.matcher(safeId).find() || totalSlots > PROXY_SLOT_THRESHOLD) {
            return "proxy_controller";
        }
        if (be instanceof dev.mineagent.bridge.pattern.PatternOutputterEntity
                || be instanceof AbstractFurnaceBlockEntity
                || be instanceof HopperBlockEntity
                || be instanceof DispenserBlockEntity
                || be instanceof DropperBlockEntity
                || be instanceof BrewingStandBlockEntity
                || MACHINE_ID_PATTERN.matcher(safeId).find()) {
            return "machine";
        }
        if (be instanceof ChestBlockEntity
                || be instanceof BarrelBlockEntity
                || be instanceof ShulkerBoxBlockEntity
                || ((STORAGE_CONTAINER_ID_PATTERN.matcher(safeId).find()
                        || safeId.startsWith("sophisticatedbackpacks:")) && totalSlots > 0)) {
            return "storage";
        }
        if (hasFluid || hasEnergy) {
            return "machine";
        }
        if (be instanceof Container || totalSlots > 0) {
            return "storage";
        }
        return "machine";
    }

    static String classifyKind(String blockId, BlockEntity be) {
        String safeId = blockId == null ? "" : blockId;
        if (be instanceof dev.mineagent.bridge.pattern.PatternOutputterEntity) return "pattern_outputter";
        if (be instanceof ChestBlockEntity) return "chest";
        if (be instanceof BarrelBlockEntity) return "barrel";
        if (be instanceof ShulkerBoxBlockEntity) return "shulker_box";
        if (be instanceof AbstractFurnaceBlockEntity) return "furnace";
        if (be instanceof HopperBlockEntity) return "hopper";
        if (be instanceof DropperBlockEntity) return "dropper";
        if (be instanceof DispenserBlockEntity) return "dispenser";
        if (PROXY_ID_PATTERN.matcher(safeId).find()) return "proxy_controller";
        if (safeId.startsWith("sophisticatedbackpacks:")
                || safeId.toLowerCase(Locale.ROOT).contains("backpack")) {
            return "backpack";
        }
        return "container";
    }

    static Map<String, JsonObject> filterItems(
            Map<String, JsonObject> items, String itemIdFilter, String componentsKeyFilter
    ) {
        if (itemIdFilter == null && componentsKeyFilter == null) {
            return items;
        }
        Map<String, JsonObject> out = new LinkedHashMap<>();
        for (Map.Entry<String, JsonObject> e : items.entrySet()) {
            JsonObject obj = e.getValue();
            String iid = Json.str(obj, "itemId", "");
            String ck = Json.str(obj, "componentsKey", null);
            if (itemIdFilter != null && !itemIdFilter.equals(iid)) continue;
            if (componentsKeyFilter != null && !componentsKeyFilter.equals(ck)) continue;
            out.put(e.getKey(), obj);
        }
        return out;
    }

    static void mergeAggregatedItem(Map<String, JsonObject> target, String key, JsonObject src) {
        JsonObject existing = target.get(key);
        if (existing != null) {
            existing.addProperty("count", Json.i(existing, "count", 0) + Json.i(src, "count", 0));
            return;
        }
        target.put(key, src.deepCopy());
    }

    private static JsonArray sourcesToJson(List<RawSnapshot> list) {
        JsonArray arr = Json.arr();
        for (RawSnapshot s : list) {
            JsonObject o = Json.obj();
            o.addProperty("sourceId", s.sourceId());
            o.addProperty("category", s.category());
            o.addProperty("blockId", s.blockId());
            if (s.blockName() != null && !s.blockName().isEmpty()) o.addProperty("blockName", s.blockName());
            o.addProperty("kind", s.kind());
            JsonArray posArr = Json.arr();
            for (BlockPos p : s.positions()) posArr.add(BlockInspector.posJson(p.getX(), p.getY(), p.getZ()));
            o.add("positions", posArr);
            o.addProperty("distance", s.distance());
            o.addProperty("direction", s.direction());
            JsonArray itemArr = Json.arr();
            for (JsonObject it : s.items().values()) itemArr.add(it);
            o.add("items", itemArr);
            o.addProperty("totalSlots", s.totalSlots());
            o.addProperty("occupiedSlots", s.occupiedSlots());
            if (s.partial()) o.addProperty("partial", true);
            if (s.crossesBoundary()) o.addProperty("crossesBoundary", true);
            if (s.hasUnverifiedDistinctViews()) o.addProperty("hasUnverifiedDistinctViews", true);
            if (s.exclusionReason() != null) o.addProperty("exclusionReason", s.exclusionReason());
            arr.add(o);
        }
        return arr;
    }

    static JsonObject skipEntry(BlockPos pos, String blockId, String reason) {
        JsonObject o = Json.obj();
        o.add("position", BlockInspector.posJson(pos.getX(), pos.getY(), pos.getZ()));
        if (blockId != null) o.addProperty("blockId", blockId);
        o.addProperty("skipReason", reason);
        return o;
    }

    static void assertPrivateSingleplayer(MinecraftServer server) {
        if (server.isPublished()) {
            throw new IllegalStateException(
                    "world is open to LAN; MineAgent nearby scan is disabled outside private singleplayer");
        }
    }

    static void assertActiveSession(MinecraftServer server, String expectedSessionId) {
        assertPrivateSingleplayer(server);
        if (!equalsNullable(expectedSessionId, GameBridge.worldSessionId())) {
            throw new IllegalStateException("world session changed during nearby scan; aborting");
        }
    }

    static double distToBlock(Vec3 eye, BlockPos pos) {
        return GameBridge.round(eye.distanceTo(new Vec3(pos.getX() + 0.5, pos.getY() + 0.5, pos.getZ() + 0.5)));
    }

    static String computeDirection(int ox, int oy, int oz, int tx, int ty, int tz) {
        int dx = tx - ox;
        int dy = ty - oy;
        int dz = tz - oz;
        if (dx == 0 && dz == 0) {
            if (dy > 0) return "above";
            if (dy < 0) return "below";
            return "here";
        }
        double angle = Math.toDegrees(Math.atan2(dz, dx)); // 0=east, 90=south, -90=north, +-180=west
        if (angle >= -22.5 && angle < 22.5) return "east";
        if (angle >= 22.5 && angle < 67.5) return "southeast";
        if (angle >= 67.5 && angle < 112.5) return "south";
        if (angle >= 112.5 && angle < 157.5) return "southwest";
        if (angle >= -67.5 && angle < -22.5) return "northeast";
        if (angle >= -112.5 && angle < -67.5) return "north";
        if (angle >= -157.5 && angle < -112.5) return "northwest";
        return "west";
    }

    static String normalizeFilter(String s) {
        if (s == null) return null;
        String trimmed = s.trim();
        return trimmed.isEmpty() ? null : trimmed;
    }

    static boolean equalsNullable(String a, String b) {
        return a == null ? b == null : a.equals(b);
    }

    static int clamp(int val, int min, int max) {
        return Math.max(min, Math.min(max, val));
    }
}
