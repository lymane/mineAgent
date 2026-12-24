package dev.mineagent.bridge;

import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonNull;
import com.google.gson.JsonObject;
import net.minecraft.core.BlockPos;
import net.minecraft.core.Direction;
import net.minecraft.core.registries.BuiltInRegistries;
import net.minecraft.core.registries.Registries;
import net.minecraft.resources.ResourceKey;
import net.minecraft.resources.ResourceLocation;
import net.minecraft.server.MinecraftServer;
import net.minecraft.server.level.ServerLevel;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.world.Container;
import net.minecraft.world.level.block.ChestBlock;
import net.minecraft.world.level.block.DispenserBlock;
import net.minecraft.world.level.block.DropperBlock;
import net.minecraft.world.level.block.HopperBlock;
import net.minecraft.world.level.block.entity.AbstractFurnaceBlockEntity;
import net.minecraft.world.level.block.entity.BlockEntity;
import net.minecraft.world.level.block.entity.BrewingStandBlockEntity;
import net.minecraft.world.level.block.entity.ChestBlockEntity;
import net.minecraft.world.level.block.entity.DispenserBlockEntity;
import net.minecraft.world.level.block.entity.DropperBlockEntity;
import net.minecraft.world.level.block.entity.HopperBlockEntity;
import net.minecraft.world.level.block.state.BlockState;
import net.minecraft.world.level.block.state.properties.BlockStateProperties;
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
import java.util.concurrent.ConcurrentHashMap;
import java.util.regex.Pattern;

/**
 * Budgeted read-only multi-region scanner for MineAgent M8 (`mc_scan_region`).
 * Reuses NearbyScanner slice budgets, never force-loads chunks, deduplicates across
 * overlapping regions before aggregation, and probes capabilities & neighbor relations.
 */
public final class RegionScanner {
    private static final String ORDINARY_BLOCKS_NOTE =
            "Chunk block-entity scan covers block entities only; ordinary blocks without block entities require point inspection via world_inspect_block.";

    private static final Pattern TRANSPORT_ID_PATTERN = Pattern.compile(
            "pipe|cable|duct|conduit|tube|bus|hopper|extractor|importer|exporter",
            Pattern.CASE_INSENSITIVE);

    private static final ConcurrentHashMap<String, Continuation> CONTINUATIONS = new ConcurrentHashMap<>();

    private record ChunkCoord(int x, int z) {}

    private record CandidateRef(BlockPos pos, String expectedBlockId, List<String> regionIds) {}

    private record Continuation(
            String sessionId,
            int dataRevision,
            String dimension,
            String playerDimension,
            String regionsSignature,
            String querySignature,
            BlockPos origin,
            Vec3 eyePos,
            List<ChunkCoord> remainingChunks,
            List<CandidateRef> pendingCandidates,
            Set<String> seenCanonicalIds,
            long expiresAtMs
    ) {}

    private record AdjacentDeviceInfo(
            String direction,
            BlockPos position,
            String blockId,
            String blockName,
            String relation,
            String linkType
    ) {}

    private record UnverifiedDetail(
            String sourceId,
            BlockPos position,
            String blockId,
            String reason
    ) {}

    private record RawDeviceSnapshot(
            String sourceId,
            String category,
            String blockId,
            String blockName,
            String kind,
            List<BlockPos> positions,
            List<String> regionIds,
            double distance,
            String direction,
            String facing,
            List<String> capabilities,
            int totalSlots,
            int occupiedSlots,
            JsonObject summary,
            List<AdjacentDeviceInfo> adjacentDevices,
            boolean partial,
            boolean crossesBoundary,
            boolean unverified,
            String unverifiedReason,
            boolean hasUnverifiedDistinctViews,
            String exclusionReason,
            Map<String, JsonObject> items,
            List<String> warnings
    ) {}

    private RegionScanner() {}

    public static void clearContinuations() {
        CONTINUATIONS.clear();
    }

    private static void evictExpiredContinuations() {
        long now = System.currentTimeMillis();
        CONTINUATIONS.entrySet().removeIf(e -> now >= e.getValue().expiresAtMs());
    }

    public static JsonObject scanRegion(JsonObject args) {
        evictExpiredContinuations();

        String playerName = Json.str(args, "player", null);
        String rawMode = Json.str(args, "mode", "devices");
        String mode = rawMode == null ? "devices" : rawMode.trim().toLowerCase(Locale.ROOT);
        if (!"devices".equals(mode) && !"inventory".equals(mode) && !"full".equals(mode)) {
            throw new IllegalArgumentException("mode must be 'devices' or 'inventory'");
        }

        if (!args.has("regionsRevision") || args.get("regionsRevision").isJsonNull()
                || !args.get("regionsRevision").getAsJsonPrimitive().isNumber()) {
            throw new IllegalArgumentException("regionsRevision is required and must be an integer");
        }
        int regionsRevision = Json.i(args, "regionsRevision", -1);
        if (regionsRevision < 0) {
            throw new IllegalArgumentException("regionsRevision must be a non-negative integer");
        }

        JsonElement regionsEl = args.get("regions");
        if (regionsEl == null || !regionsEl.isJsonArray() || regionsEl.getAsJsonArray().size() == 0) {
            throw new IllegalArgumentException("regions must be a non-empty array");
        }
        List<RegionGeometry> regions = new ArrayList<>();
        Set<String> seenRegionIds = new HashSet<>();
        String expectedDim = null;
        for (JsonElement el : regionsEl.getAsJsonArray()) {
            if (!el.isJsonObject()) {
                throw new IllegalArgumentException("each region entry must be a JSON object");
            }
            RegionGeometry geom = RegionGeometry.parse(el.getAsJsonObject());
            if (expectedDim == null) {
                expectedDim = geom.dimension();
            } else if (!expectedDim.equals(geom.dimension())) {
                throw new IllegalArgumentException(
                        "cross_dimension_regions: all regions in a scan must share the same dimension ("
                                + expectedDim + " vs " + geom.dimension() + ")");
            }
            if (seenRegionIds.add(geom.id())) {
                regions.add(geom);
            }
        }
        final String targetDim = expectedDim;
        final String regionsSig = RegionGeometry.computeRegionsSignature(regionsRevision, regions);

        JsonObject deviceFilter = Json.sub(args, "deviceFilter");
        String filterBlockId = NearbyScanner.normalizeFilter(Json.str(deviceFilter, "blockId", null));
        String filterKind = NearbyScanner.normalizeFilter(Json.str(deviceFilter, "kind", null));
        String filterCategory = NearbyScanner.normalizeFilter(Json.str(deviceFilter, "category", null));
        if (filterCategory != null
                && !"storage".equals(filterCategory)
                && !"machine".equals(filterCategory)
                && !"proxy_controller".equals(filterCategory)) {
            throw new IllegalArgumentException("deviceFilter.category must be 'storage', 'machine', or 'proxy_controller'");
        }

        String itemIdFilter = NearbyScanner.normalizeFilter(Json.str(args, "itemId", null));
        String componentsKeyFilter = NearbyScanner.normalizeFilter(Json.str(args, "componentsKey", null));
        String cursor = NearbyScanner.normalizeFilter(Json.str(args, "cursor", null));
        int page = Math.max(0, Json.i(args, "page", 0));
        int limit = NearbyScanner.clamp(Json.i(args, "limit", 20), 1, NearbyScanner.MAX_CANDIDATES_PER_BATCH);

        String querySig = mode + "|"
                + nullSafe(filterBlockId) + "|"
                + nullSafe(filterKind) + "|"
                + nullSafe(filterCategory) + "|"
                + nullSafe(itemIdFilter) + "|"
                + nullSafe(componentsKeyFilter);

        String startedAt = Instant.now().toString();
        long startNanos = System.nanoTime();

        final class DiscoveryState {
            String sessionId;
            int dataRevision;
            String playerDimension;
            BlockPos origin;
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
            NearbyScanner.assertPrivateSingleplayer(server);
            ServerPlayer player = GameBridge.player(playerName);
            String playerDim = player.level().dimension().location().toString();
            ResourceLocation dimRl = ResourceLocation.tryParse(targetDim);
            ServerLevel level = dimRl == null
                    ? null
                    : server.getLevel(ResourceKey.create(Registries.DIMENSION, dimRl));
            if (level == null) {
                throw new IllegalArgumentException("unknown or unloaded dimension: " + targetDim);
            }

            String sessionId = GameBridge.worldSessionId();
            int dataRev = GameBridge.dataRevision();

            DiscoveryState d = new DiscoveryState();
            d.sessionId = sessionId;
            d.dataRevision = dataRev;
            d.playerDimension = playerDim;

            List<ChunkCoord> chunksToScan;
            List<CandidateRef> seedCandidates = new ArrayList<>();

            if (cursor != null) {
                Continuation cont = CONTINUATIONS.remove(cursor);
                if (cont == null || System.currentTimeMillis() >= cont.expiresAtMs()) {
                    throw new IllegalStateException("scan cursor expired or invalid; restart scan");
                }
                if (!cont.sessionId().equals(sessionId)
                        || cont.dataRevision() != dataRev
                        || !cont.dimension().equals(targetDim)
                        || !cont.playerDimension().equals(playerDim)
                        || !cont.regionsSignature().equals(regionsSig)
                        || !cont.querySignature().equals(querySig)) {
                    throw new IllegalStateException(
                            "scan cursor invalidated by region edit, reload, or dimension change; restart scan");
                }
                d.origin = cont.origin();
                d.eyePos = cont.eyePos();
                chunksToScan = new ArrayList<>(cont.remainingChunks());
                seedCandidates.addAll(cont.pendingCandidates());
                d.priorCanonicalIds.addAll(cont.seenCanonicalIds());
            } else {
                if (playerDim.equals(targetDim)) {
                    d.origin = player.blockPosition();
                    d.eyePos = player.getEyePosition();
                } else {
                    int minX = Integer.MAX_VALUE;
                    int maxX = Integer.MIN_VALUE;
                    int minY = Integer.MAX_VALUE;
                    int maxY = Integer.MIN_VALUE;
                    int minZ = Integer.MAX_VALUE;
                    int maxZ = Integer.MIN_VALUE;
                    for (RegionGeometry r : regions) {
                        minX = Math.min(minX, r.minX());
                        maxX = Math.max(maxX, r.maxX());
                        minY = Math.min(minY, r.minY());
                        maxY = Math.max(maxY, r.maxY());
                        minZ = Math.min(minZ, r.minZ());
                        maxZ = Math.max(maxZ, r.maxZ());
                    }
                    int cx = (int) Math.floor((minX + (double) maxX) / 2.0);
                    int cy = (int) Math.floor((minY + (double) maxY) / 2.0);
                    int cz = (int) Math.floor((minZ + (double) maxZ) / 2.0);
                    d.origin = new BlockPos(cx, cy, cz);
                    d.eyePos = new Vec3(cx + 0.5, cy + 0.5, cz + 0.5);
                }

                Set<ChunkCoord> uniqueChunks = new LinkedHashSet<>();
                for (RegionGeometry r : regions) {
                    int cMinX = r.chunkMinX();
                    int cMaxX = r.chunkMaxX();
                    int cMinZ = r.chunkMinZ();
                    int cMaxZ = r.chunkMaxZ();
                    for (int cx = cMinX; cx <= cMaxX; cx++) {
                        for (int cz = cMinZ; cz <= cMaxZ; cz++) {
                            if (r.intersectsChunk(cx, cz)) {
                                uniqueChunks.add(new ChunkCoord(cx, cz));
                            }
                        }
                    }
                }

                int refCX = d.origin.getX() >> 4;
                int refCZ = d.origin.getZ() >> 4;
                chunksToScan = new ArrayList<>(uniqueChunks);
                chunksToScan.sort(Comparator
                        .comparingInt((ChunkCoord c) -> (c.x - refCX) * (c.x - refCX) + (c.z - refCZ) * (c.z - refCZ))
                        .thenComparingInt(c -> c.x)
                        .thenComparingInt(c -> c.z));
            }

            d.requestedChunks = chunksToScan.size();
            int chunkBudget = NearbyScanner.MAX_CHUNKS_PER_BATCH;

            for (CandidateRef ref : seedCandidates) {
                if (d.candidates.size() < NearbyScanner.MAX_CANDIDATES_PER_BATCH) d.candidates.add(ref);
                else d.overflowCandidates.add(ref);
            }

            int idx = 0;
            while (idx < chunksToScan.size()
                    && idx < chunkBudget
                    && d.candidates.size() < NearbyScanner.MAX_CANDIDATES_PER_BATCH) {
                ChunkCoord cc = chunksToScan.get(idx++);
                LevelChunk chunk = level.getChunkSource().getChunkNow(cc.x(), cc.z());
                if (chunk == null) {
                    d.unloadedChunks++;
                    int centerX = (cc.x() << 4) + 8;
                    int centerZ = (cc.z() << 4) + 8;
                    d.unloadedDirections.add(NearbyScanner.computeDirection(
                            d.origin.getX(), d.origin.getY(), d.origin.getZ(),
                            centerX, d.origin.getY(), centerZ));
                    continue;
                }
                d.loadedChunks++;
                for (BlockEntity be : chunk.getBlockEntities().values()) {
                    BlockPos pos = be.getBlockPos();
                    List<String> matched = matchingRegionIds(regions, pos);
                    if (matched.isEmpty()) continue;
                    String blockId = String.valueOf(BuiltInRegistries.BLOCK.getKey(be.getBlockState().getBlock()));
                    CandidateRef ref = new CandidateRef(pos.immutable(), blockId, matched);
                    if (d.candidates.size() < NearbyScanner.MAX_CANDIDATES_PER_BATCH) d.candidates.add(ref);
                    else d.overflowCandidates.add(ref);
                }
            }

            while (idx < chunksToScan.size()) {
                d.remainingChunks.add(chunksToScan.get(idx++));
            }
            return d;
        }, 10000);

        // Phase 2: Time-sliced snapshotting on integrated server thread (max 16 candidates or 2ms per slice).
        List<RawDeviceSnapshot> collected = new ArrayList<>();
        List<JsonObject> skippedSources = new ArrayList<>();
        List<UnverifiedDetail> unverifiedDetails = new ArrayList<>();
        List<String> warnings = new ArrayList<>();
        Set<String> seenCanonicalIds = new HashSet<>(disc.priorCanonicalIds);
        int[] sliceCount = { 0 };
        double[] maxSliceMs = { 0.0 };
        int[] cursorIdx = { 0 };
        int[] skippedCount = { 0 };

        while (cursorIdx[0] < disc.candidates.size()) {
            long sliceStart = System.nanoTime();

            GameBridge.onServer(() -> {
                MinecraftServer server = GameBridge.server();
                NearbyScanner.assertActiveSession(server, disc.sessionId);
                ServerPlayer player = GameBridge.player(playerName);
                String currentPlayerDim = player.level().dimension().location().toString();
                if (!currentPlayerDim.equals(disc.playerDimension)) {
                    throw new IllegalStateException("dimension changed during region scan; restart scan");
                }
                ResourceLocation dimRl = ResourceLocation.tryParse(targetDim);
                ServerLevel level = dimRl == null
                        ? null
                        : server.getLevel(ResourceKey.create(Registries.DIMENSION, dimRl));
                if (level == null) {
                    throw new IllegalStateException("target dimension unavailable during region scan; restart scan");
                }

                int localProcessed = 0;
                long localStart = System.nanoTime();
                while (cursorIdx[0] < disc.candidates.size()
                        && localProcessed < NearbyScanner.MAX_CANDIDATES_PER_SLICE
                        && (localProcessed == 0 || (System.nanoTime() - localStart) < NearbyScanner.MAX_SLICE_NANOS)) {
                    CandidateRef ref = disc.candidates.get(cursorIdx[0]++);
                    localProcessed++;

                    BlockPos pos = ref.pos();
                    if (!level.isLoaded(pos)) {
                        skippedCount[0]++;
                        skippedSources.add(NearbyScanner.skipEntry(pos, ref.expectedBlockId(), "chunk_unloaded_during_scan"));
                        continue;
                    }
                    BlockState state = level.getBlockState(pos);
                    String currentBlockId = String.valueOf(BuiltInRegistries.BLOCK.getKey(state.getBlock()));
                    if (!currentBlockId.equals(ref.expectedBlockId())) {
                        skippedCount[0]++;
                        skippedSources.add(NearbyScanner.skipEntry(pos, currentBlockId, "block_replaced_during_scan"));
                        continue;
                    }
                    BlockEntity be = level.getBlockEntity(pos);
                    if (be == null || be.isRemoved()) {
                        skippedCount[0]++;
                        skippedSources.add(NearbyScanner.skipEntry(pos, currentBlockId, "block_removed_during_scan"));
                        continue;
                    }

                    readRegionCandidateSnapshot(
                            level, targetDim, regions, disc.origin, disc.eyePos, pos, state, be,
                            currentBlockId, ref.regionIds(), seenCanonicalIds,
                            collected, skippedSources, unverifiedDetails, skippedCount, warnings);
                }
                return null;
            }, 10000);

            sliceCount[0]++;
            double sliceMs = (System.nanoTime() - sliceStart) / 1_000_000.0;
            if (sliceMs > maxSliceMs[0]) maxSliceMs[0] = sliceMs;

            if (cursorIdx[0] < disc.candidates.size()) {
                try {
                    Thread.sleep(NearbyScanner.SLICE_YIELD_MS);
                } catch (InterruptedException ie) {
                    Thread.currentThread().interrupt();
                    throw new IllegalStateException("interrupted during region scan");
                }
            }
        }

        // Final boundary re-check before returning results.
        GameBridge.onServer(() -> {
            NearbyScanner.assertActiveSession(GameBridge.server(), disc.sessionId);
            ServerPlayer player = GameBridge.player(playerName);
            if (!player.level().dimension().location().toString().equals(disc.playerDimension)) {
                throw new IllegalStateException("dimension changed during region scan; restart scan");
            }
            return null;
        }, 5000);

        boolean hasMoreBatches = !disc.remainingChunks.isEmpty() || !disc.overflowCandidates.isEmpty();
        String nextCursor = null;
        if (hasMoreBatches) {
            nextCursor = "rscan_" + UUID.randomUUID().toString().replace("-", "").substring(0, 12);
            CONTINUATIONS.put(nextCursor, new Continuation(
                    disc.sessionId,
                    disc.dataRevision,
                    targetDim,
                    disc.playerDimension,
                    regionsSig,
                    querySig,
                    disc.origin,
                    disc.eyePos,
                    disc.remainingChunks,
                    disc.overflowCandidates,
                    new HashSet<>(seenCanonicalIds),
                    System.currentTimeMillis() + NearbyScanner.CURSOR_TTL_MS
            ));
        }

        // Phase 3: Off-thread filtering, summary, deduplicated aggregation, sorting, and pagination.
        List<RawDeviceSnapshot> filteredDevices = new ArrayList<>();
        List<RawDeviceSnapshot> storageSources = new ArrayList<>();
        List<RawDeviceSnapshot> machineSources = new ArrayList<>();
        List<RawDeviceSnapshot> proxySources = new ArrayList<>();
        Map<String, JsonObject> aggregatedItems = new LinkedHashMap<>();

        for (RawDeviceSnapshot snap : collected) {
            if (filterBlockId != null && !filterBlockId.equals(snap.blockId())) continue;
            if (filterKind != null && !filterKind.equals(snap.kind())) continue;
            if (filterCategory != null && !filterCategory.equals(snap.category())) continue;

            Map<String, JsonObject> filteredItems = NearbyScanner.filterItems(snap.items(), itemIdFilter, componentsKeyFilter);
            if ((itemIdFilter != null || componentsKeyFilter != null) && filteredItems.isEmpty()) {
                continue;
            }

            RawDeviceSnapshot viewSnap = new RawDeviceSnapshot(
                    snap.sourceId(), snap.category(), snap.blockId(), snap.blockName(), snap.kind(),
                    snap.positions(), snap.regionIds(), snap.distance(), snap.direction(), snap.facing(),
                    snap.capabilities(), snap.totalSlots(), snap.occupiedSlots(), snap.summary(),
                    snap.adjacentDevices(), snap.partial(), snap.crossesBoundary(), snap.unverified(),
                    snap.unverifiedReason(), snap.hasUnverifiedDistinctViews(), snap.exclusionReason(),
                    filteredItems, snap.warnings()
            );
            filteredDevices.add(viewSnap);

            switch (snap.category()) {
                case "machine" -> machineSources.add(viewSnap);
                case "proxy_controller" -> proxySources.add(viewSnap);
                default -> {
                    storageSources.add(viewSnap);
                    for (Map.Entry<String, JsonObject> e : filteredItems.entrySet()) {
                        NearbyScanner.mergeAggregatedItem(aggregatedItems, e.getKey(), e.getValue());
                    }
                }
            }
        }

        Comparator<RawDeviceSnapshot> sorter = Comparator
                .comparingDouble(RawDeviceSnapshot::distance)
                .thenComparing(s -> s.positions().get(0), BlockInspector::comparePos);
        filteredDevices.sort(sorter);
        storageSources.sort(sorter);
        machineSources.sort(sorter);
        proxySources.sort(sorter);

        // Full-batch deviceSummary grouped by (blockId, kind, category).
        Map<String, DeviceGroup> summaryMap = new LinkedHashMap<>();
        for (RawDeviceSnapshot d : filteredDevices) {
            String key = d.blockId() + "|" + d.kind() + "|" + d.category();
            DeviceGroup grp = summaryMap.computeIfAbsent(key,
                    k -> new DeviceGroup(d.blockId(), d.blockName(), d.kind(), d.category()));
            grp.count++;
            grp.regionIds.addAll(d.regionIds());
        }
        List<DeviceGroup> summaryList = new ArrayList<>(summaryMap.values());
        summaryList.sort(Comparator.comparingInt((DeviceGroup g) -> -g.count).thenComparing(g -> g.blockId));

        int totalDevices = filteredDevices.size();
        int devFrom = Math.min(page * limit, totalDevices);
        int devTo = Math.min(devFrom + limit, totalDevices);
        List<RawDeviceSnapshot> devicePage = filteredDevices.subList(devFrom, devTo);

        int totalSources = storageSources.size();
        int srcFrom = Math.min(page * limit, totalSources);
        int srcTo = Math.min(srcFrom + limit, totalSources);
        List<RawDeviceSnapshot> sourcePage = storageSources.subList(srcFrom, srcTo);

        boolean hasMorePages = "inventory".equals(mode) ? (srcTo < totalSources) : (devTo < totalDevices);

        String completedAt = Instant.now().toString();
        double totalMs = Math.round(((System.nanoTime() - startNanos) / 1_000_000.0) * 100.0) / 100.0;
        double roundedMaxSlice = Math.round(maxSliceMs[0] * 100.0) / 100.0;

        JsonObject out = Json.obj();
        out.addProperty("regionsRevision", regionsRevision);
        out.addProperty("dimension", targetDim);

        JsonObject window = Json.obj();
        window.addProperty("startedAt", startedAt);
        window.addProperty("completedAt", completedAt);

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
        coverage.addProperty("unverifiedSources", unverifiedDetails.size());
        JsonArray unverifiedArr = Json.arr();
        for (UnverifiedDetail ud : unverifiedDetails) {
            JsonObject uo = Json.obj();
            uo.addProperty("sourceId", ud.sourceId());
            uo.add("position", BlockInspector.posJson(ud.position().getX(), ud.position().getY(), ud.position().getZ()));
            if (ud.blockId() != null) uo.addProperty("blockId", ud.blockId());
            uo.addProperty("reason", ud.reason());
            unverifiedArr.add(uo);
        }
        coverage.add("unverifiedSourceDetails", unverifiedArr);
        coverage.addProperty("truncated", hasMoreBatches);
        coverage.addProperty("completeWithinScope",
                disc.unloadedChunks == 0 && skippedCount[0] == 0 && unverifiedDetails.isEmpty() && !hasMoreBatches);
        coverage.addProperty("ordinaryBlocksNote", ORDINARY_BLOCKS_NOTE);
        coverage.add("samplingWindow", window.deepCopy());
        JsonObject stats = Json.obj();
        stats.addProperty("slices", sliceCount[0]);
        stats.addProperty("maxSliceMs", roundedMaxSlice);
        stats.addProperty("totalMs", totalMs);
        coverage.add("stats", stats);
        out.add("coverage", coverage);
        out.add("samplingWindow", window);

        JsonArray summaryArr = Json.arr();
        for (DeviceGroup grp : summaryList) {
            JsonObject go = Json.obj();
            go.addProperty("blockId", grp.blockId);
            if (grp.blockName != null && !grp.blockName.isEmpty()) go.addProperty("blockName", grp.blockName);
            go.addProperty("kind", grp.kind);
            go.addProperty("category", grp.category);
            go.addProperty("count", grp.count);
            JsonArray rids = Json.arr();
            for (String rid : grp.regionIds) rids.add(rid);
            go.add("regionIds", rids);
            summaryArr.add(go);
        }
        out.add("deviceSummary", summaryArr);
        out.add("devices", devicesToJson(devicePage));

        JsonArray itemsArr = Json.arr();
        for (JsonObject it : aggregatedItems.values()) itemsArr.add(it);
        out.add("items", itemsArr);
        out.add("sources", sourcesToJson(sourcePage));
        out.add("machineSources", sourcesToJson(machineSources));
        out.add("proxySources", sourcesToJson(proxySources));

        JsonObject pagination = Json.obj();
        pagination.addProperty("page", page);
        pagination.addProperty("pageSize", limit);
        pagination.addProperty("totalDevices", totalDevices);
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

    private static final class DeviceGroup {
        final String blockId;
        final String blockName;
        final String kind;
        final String category;
        int count;
        final Set<String> regionIds = new LinkedHashSet<>();

        DeviceGroup(String blockId, String blockName, String kind, String category) {
            this.blockId = blockId;
            this.blockName = blockName;
            this.kind = kind;
            this.category = category;
        }
    }

    private static void readRegionCandidateSnapshot(
            ServerLevel level,
            String dim,
            List<RegionGeometry> regions,
            BlockPos origin,
            Vec3 eyePos,
            BlockPos pos,
            BlockState state,
            BlockEntity be,
            String blockId,
            List<String> fallbackRegionIds,
            Set<String> seenCanonicalIds,
            List<RawDeviceSnapshot> collected,
            List<JsonObject> skippedSources,
            List<UnverifiedDetail> unverifiedDetails,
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
            String canonicalId = "double_chest:" + dim + ":"
                    + first.getX() + "," + first.getY() + "," + first.getZ() + "|"
                    + second.getX() + "," + second.getY() + "," + second.getZ();
            if (!seenCanonicalIds.add(canonicalId)) {
                return;
            }

            List<String> firstRegions = matchingRegionIds(regions, first);
            List<String> secondRegions = matchingRegionIds(regions, second);
            Set<String> unionRegionIds = new LinkedHashSet<>(firstRegions);
            unionRegionIds.addAll(secondRegions);
            if (unionRegionIds.isEmpty()) {
                unionRegionIds.addAll(fallbackRegionIds);
            }
            int inRegionHalves = (firstRegions.isEmpty() ? 0 : 1) + (secondRegions.isEmpty() ? 0 : 1);
            boolean crossesBoundary = (inRegionHalves == 1);

            boolean partial = false;
            boolean unverified = false;
            String unverifiedReason = null;
            int totalSlots = 0;
            int occupiedSlots = 0;
            Map<String, JsonObject> agg = new LinkedHashMap<>();
            List<String> localWarnings = new ArrayList<>();
            int validHalves = 0;

            BlockPos[] halves = { first, second };
            for (BlockPos hp : halves) {
                if (!level.isLoaded(hp)) {
                    partial = true;
                    unverified = true;
                    if (unverifiedReason == null) unverifiedReason = "partner_chunk_unloaded";
                    String msg = "Double chest half at " + hp.getX() + "," + hp.getY() + "," + hp.getZ() + " is unloaded.";
                    localWarnings.add(msg);
                    unverifiedDetails.add(new UnverifiedDetail(canonicalId, hp.immutable(), blockId, "partner_chunk_unloaded"));
                    continue;
                }
                BlockEntity hbe = level.getBlockEntity(hp);
                if (!(hbe instanceof ChestBlockEntity cbe)) {
                    partial = true;
                    unverified = true;
                    if (unverifiedReason == null) unverifiedReason = "missing_partner_block_entity";
                    localWarnings.add("Double chest half at " + hp.getX() + "," + hp.getY() + "," + hp.getZ() + " has no chest block entity.");
                    unverifiedDetails.add(new UnverifiedDetail(canonicalId, hp.immutable(), blockId, "missing_partner_block_entity"));
                    continue;
                }
                String hSkip = BlockInspector.checkContainerSafety(level, cbe);
                if (hSkip != null) {
                    partial = true;
                    unverified = true;
                    if (unverifiedReason == null) unverifiedReason = hSkip;
                    skippedCount[0]++;
                    skippedSources.add(NearbyScanner.skipEntry(hp, blockId, hSkip));
                    localWarnings.add("Double chest half skipped: " + hSkip);
                    unverifiedDetails.add(new UnverifiedDetail(canonicalId, hp.immutable(), blockId, hSkip));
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
            warnings.addAll(localWarnings);
            if (validHalves == 0) {
                return;
            }

            double dist = Math.min(
                    NearbyScanner.distToBlock(eyePos, first),
                    NearbyScanner.distToBlock(eyePos, second));
            String dir = NearbyScanner.computeDirection(origin.getX(), origin.getY(), origin.getZ(),
                    first.getX(), first.getY(), first.getZ());
            String facing = readFacing(state);

            Map<BlockPos, AdjacentDeviceInfo> adjMap = new LinkedHashMap<>();
            inspectAdjacentForBlock(level, first, state, be, true, second, adjMap);
            if (level.isLoaded(second)) {
                BlockState secondState = level.getBlockState(second);
                BlockEntity secondBe = level.getBlockEntity(second);
                inspectAdjacentForBlock(level, second, secondState, secondBe, true, first, adjMap);
            }

            JsonObject summary = Json.obj();
            summary.addProperty("totalSlots", totalSlots);
            summary.addProperty("occupiedSlots", occupiedSlots);
            summary.addProperty("distinctItems", agg.size());

            collected.add(new RawDeviceSnapshot(
                    canonicalId,
                    "storage",
                    blockId,
                    blockName,
                    "double_chest",
                    List.of(first.immutable(), second.immutable()),
                    List.copyOf(unionRegionIds),
                    dist,
                    dir,
                    facing,
                    List.of("items"),
                    totalSlots,
                    occupiedSlots,
                    summary,
                    List.copyOf(adjMap.values()),
                    partial,
                    crossesBoundary,
                    unverified,
                    unverifiedReason,
                    false,
                    null,
                    agg,
                    localWarnings
            ));
            return;
        }

        String skipReason = BlockInspector.checkContainerSafety(level, be);
        if (skipReason != null) {
            skippedCount[0]++;
            skippedSources.add(NearbyScanner.skipEntry(pos, blockId, skipReason));
            return;
        }

        List<String> localWarnings = new ArrayList<>();
        JsonArray itemViews = Json.arr();
        JsonArray fluidViews = Json.arr();
        JsonArray energyViews = Json.arr();
        BlockInspector.readItemCapabilities(level, pos, be, itemViews, localWarnings);
        BlockInspector.readFluidCapabilities(level, pos, fluidViews, localWarnings);
        BlockInspector.readEnergyCapabilities(level, pos, energyViews, localWarnings);

        boolean hasItems = itemViews.size() > 0;
        boolean hasFluids = fluidViews.size() > 0;
        boolean hasEnergy = energyViews.size() > 0;
        boolean isKnownDevice = hasItems || hasFluids || hasEnergy
                || (be instanceof Container)
                || (be instanceof AbstractFurnaceBlockEntity)
                || (be instanceof HopperBlockEntity)
                || (be instanceof DropperBlockEntity)
                || (be instanceof DispenserBlockEntity)
                || (be instanceof BrewingStandBlockEntity)
                || NearbyScanner.MACHINE_ID_PATTERN.matcher(blockId).find()
                || NearbyScanner.PROXY_ID_PATTERN.matcher(blockId).find()
                || TRANSPORT_ID_PATTERN.matcher(blockId).find();

        if (!isKnownDevice) {
            return;
        }

        int totalSlots = 0;
        int occupiedSlots = 0;
        boolean hasUnverifiedDistinct = itemViews.size() > 1;
        Map<String, JsonObject> agg = new LinkedHashMap<>();

        if (hasItems) {
            JsonObject primaryView = itemViews.get(0).getAsJsonObject();
            totalSlots = Json.i(primaryView, "totalSlots", 0);
            occupiedSlots = Json.i(primaryView, "occupiedSlots", 0);
            if (hasUnverifiedDistinct) {
                warnings.add("Multiple unverified distinct item views at "
                        + pos.getX() + "," + pos.getY() + "," + pos.getZ()
                        + "; only the primary view is included in storage totals.");
            }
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
        }

        List<String> caps = new ArrayList<>();
        if (hasItems) caps.add("items");
        if (hasFluids) caps.add("fluids");
        if (hasEnergy) caps.add("energy");

        String category = NearbyScanner.classifyCategory(blockId, be, totalSlots, hasFluids, hasEnergy);
        String exclusionReason = "proxy_controller".equals(category) ? "suspected_proxy_controller" : null;
        String kind = NearbyScanner.classifyKind(blockId, be);
        if ("container".equals(kind) && !hasItems && (hasFluids || hasEnergy)) {
            kind = "machine";
        }

        String sourceId = kind + ":" + dim + ":" + pos.getX() + "," + pos.getY() + "," + pos.getZ();
        if (!seenCanonicalIds.add(sourceId)) {
            return;
        }

        List<String> regionIds = matchingRegionIds(regions, pos);
        if (regionIds.isEmpty()) {
            regionIds = fallbackRegionIds;
        }

        double dist = NearbyScanner.distToBlock(eyePos, pos);
        String dir = NearbyScanner.computeDirection(origin.getX(), origin.getY(), origin.getZ(),
                pos.getX(), pos.getY(), pos.getZ());
        String facing = readFacing(state);

        Map<BlockPos, AdjacentDeviceInfo> adjMap = new LinkedHashMap<>();
        inspectAdjacentForBlock(level, pos, state, be, false, null, adjMap);

        JsonObject summary = buildDeviceSummary(totalSlots, occupiedSlots, agg.size(), fluidViews, energyViews);
        warnings.addAll(localWarnings);

        collected.add(new RawDeviceSnapshot(
                sourceId,
                category,
                blockId,
                blockName,
                kind,
                List.of(pos.immutable()),
                regionIds,
                dist,
                dir,
                facing,
                caps,
                totalSlots,
                occupiedSlots,
                summary,
                List.copyOf(adjMap.values()),
                false,
                false,
                false,
                null,
                hasUnverifiedDistinct,
                exclusionReason,
                agg,
                localWarnings
        ));
    }

    private static void inspectAdjacentForBlock(
            ServerLevel level,
            BlockPos basePos,
            BlockState baseState,
            BlockEntity baseBe,
            boolean baseIsDoubleChest,
            BlockPos doubleChestPartnerPos,
            Map<BlockPos, AdjacentDeviceInfo> outMap
    ) {
        String baseBlockId = String.valueOf(BuiltInRegistries.BLOCK.getKey(baseState.getBlock()));
        for (Direction dir : Direction.values()) {
            BlockPos neighborPos = basePos.relative(dir);
            if (!level.isLoaded(neighborPos)) {
                continue;
            }
            BlockState neighborState = level.getBlockState(neighborPos);
            if (neighborState.isAir()) {
                continue;
            }
            BlockEntity neighborBe = level.getBlockEntity(neighborPos);
            String neighborBlockId = String.valueOf(BuiltInRegistries.BLOCK.getKey(neighborState.getBlock()));

            boolean isPairedHalf = baseIsDoubleChest && neighborPos.equals(doubleChestPartnerPos);
            boolean neighborHasCap = hasAnyBlockCapability(level, neighborPos, dir.getOpposite());
            boolean neighborIsDevice = isPairedHalf
                    || neighborBe != null
                    || neighborHasCap
                    || TRANSPORT_ID_PATTERN.matcher(neighborBlockId).find()
                    || NearbyScanner.MACHINE_ID_PATTERN.matcher(neighborBlockId).find()
                    || NearbyScanner.PROXY_ID_PATTERN.matcher(neighborBlockId).find();

            if (!neighborIsDevice) {
                continue;
            }

            String relation = "position_adjacent";
            String linkType = null;

            if (isPairedHalf) {
                relation = "verified_connected";
                linkType = "double_chest_pair";
            } else if (isDirectionalMoverConnected(level, basePos, baseState, baseBe, neighborPos, neighborState, neighborBe, dir)) {
                relation = "verified_connected";
                linkType = "directional_mover";
            } else if (isCapabilityTransportConnected(level, basePos, baseBlockId, neighborPos, neighborBlockId, dir)) {
                relation = "verified_connected";
                linkType = "capability_transport";
            }

            BlockPos key = neighborPos.immutable();
            AdjacentDeviceInfo nextInfo = new AdjacentDeviceInfo(
                    dir.getName(),
                    key,
                    neighborBlockId,
                    neighborState.getBlock().getName().getString(),
                    relation,
                    linkType
            );
            AdjacentDeviceInfo prev = outMap.get(key);
            if (prev == null || ("position_adjacent".equals(prev.relation()) && "verified_connected".equals(relation))) {
                outMap.put(key, nextInfo);
            }
        }
    }

    private static boolean isDirectionalMoverConnected(
            ServerLevel level,
            BlockPos aPos,
            BlockState aState,
            BlockEntity aBe,
            BlockPos bPos,
            BlockState bState,
            BlockEntity bBe,
            Direction aToB
    ) {
        if (isDirectionalMover(aState) && aToB.equals(moverFacing(aState))) {
            if (acceptsItemsOnSide(level, bPos, bBe, aToB.getOpposite())) {
                return true;
            }
        }
        if (isDirectionalMover(bState) && aToB.getOpposite().equals(moverFacing(bState))) {
            if (acceptsItemsOnSide(level, aPos, aBe, aToB)) {
                return true;
            }
        }
        return false;
    }

    private static boolean isDirectionalMover(BlockState state) {
        var block = state.getBlock();
        return block instanceof HopperBlock || block instanceof DropperBlock || block instanceof DispenserBlock;
    }

    private static Direction moverFacing(BlockState state) {
        if (state.hasProperty(HopperBlock.FACING)) {
            return state.getValue(HopperBlock.FACING);
        }
        if (state.hasProperty(DispenserBlock.FACING)) {
            return state.getValue(DispenserBlock.FACING);
        }
        if (state.hasProperty(BlockStateProperties.FACING)) {
            return state.getValue(BlockStateProperties.FACING);
        }
        return null;
    }

    private static boolean acceptsItemsOnSide(ServerLevel level, BlockPos pos, BlockEntity be, Direction side) {
        if (be instanceof Container) return true;
        try {
            if (level.getCapability(Capabilities.ItemHandler.BLOCK, pos, side) != null) return true;
            return level.getCapability(Capabilities.ItemHandler.BLOCK, pos, null) != null;
        } catch (Throwable ignored) {
            return false;
        }
    }

    private static boolean isCapabilityTransportConnected(
            ServerLevel level,
            BlockPos aPos,
            String aBlockId,
            BlockPos bPos,
            String bBlockId,
            Direction aToB
    ) {
        boolean hasTransport = TRANSPORT_ID_PATTERN.matcher(aBlockId).find()
                || TRANSPORT_ID_PATTERN.matcher(bBlockId).find();
        if (!hasTransport) {
            return false;
        }
        Direction bToA = aToB.getOpposite();
        try {
            if (level.getCapability(Capabilities.ItemHandler.BLOCK, aPos, aToB) != null
                    && level.getCapability(Capabilities.ItemHandler.BLOCK, bPos, bToA) != null) {
                return true;
            }
        } catch (Throwable ignored) {
            // keep checking other capability kinds
        }
        try {
            if (level.getCapability(Capabilities.FluidHandler.BLOCK, aPos, aToB) != null
                    && level.getCapability(Capabilities.FluidHandler.BLOCK, bPos, bToA) != null) {
                return true;
            }
        } catch (Throwable ignored) {
            // keep checking other capability kinds
        }
        try {
            if (level.getCapability(Capabilities.EnergyStorage.BLOCK, aPos, aToB) != null
                    && level.getCapability(Capabilities.EnergyStorage.BLOCK, bPos, bToA) != null) {
                return true;
            }
        } catch (Throwable ignored) {
            // keep default
        }
        return false;
    }

    private static boolean hasAnyBlockCapability(ServerLevel level, BlockPos pos, Direction side) {
        try {
            if (level.getCapability(Capabilities.ItemHandler.BLOCK, pos, side) != null) return true;
            if (level.getCapability(Capabilities.FluidHandler.BLOCK, pos, side) != null) return true;
            if (level.getCapability(Capabilities.EnergyStorage.BLOCK, pos, side) != null) return true;
        } catch (Throwable ignored) {
            return false;
        }
        return false;
    }

    private static String readFacing(BlockState state) {
        if (state.hasProperty(BlockStateProperties.FACING)) {
            return state.getValue(BlockStateProperties.FACING).getName();
        }
        if (state.hasProperty(BlockStateProperties.HORIZONTAL_FACING)) {
            return state.getValue(BlockStateProperties.HORIZONTAL_FACING).getName();
        }
        if (state.hasProperty(HopperBlock.FACING)) {
            return state.getValue(HopperBlock.FACING).getName();
        }
        return null;
    }

    private static JsonObject buildDeviceSummary(
            int totalSlots,
            int occupiedSlots,
            int distinctItems,
            JsonArray fluidViews,
            JsonArray energyViews
    ) {
        JsonObject summary = Json.obj();
        if (totalSlots > 0 || distinctItems > 0) {
            summary.addProperty("totalSlots", totalSlots);
            summary.addProperty("occupiedSlots", occupiedSlots);
            summary.addProperty("distinctItems", distinctItems);
        }
        if (fluidViews.size() > 0) {
            JsonObject primaryFluid = fluidViews.get(0).getAsJsonObject();
            JsonArray tanks = primaryFluid.getAsJsonArray("tanks");
            summary.addProperty("fluidTanks", tanks == null ? 0 : tanks.size());
        }
        if (energyViews.size() > 0) {
            JsonObject primaryEnergy = energyViews.get(0).getAsJsonObject();
            summary.addProperty("energyStored", Json.i(primaryEnergy, "stored", 0));
            summary.addProperty("energyCapacity", Json.i(primaryEnergy, "capacity", 0));
        }
        return summary;
    }

    private static List<String> matchingRegionIds(List<RegionGeometry> regions, BlockPos pos) {
        List<String> matched = new ArrayList<>();
        for (RegionGeometry r : regions) {
            if (r.contains(pos)) {
                matched.add(r.id());
            }
        }
        return matched;
    }

    private static JsonArray devicesToJson(List<RawDeviceSnapshot> list) {
        JsonArray arr = Json.arr();
        for (RawDeviceSnapshot d : list) {
            JsonObject o = Json.obj();
            o.addProperty("sourceId", d.sourceId());
            o.addProperty("blockId", d.blockId());
            if (d.blockName() != null && !d.blockName().isEmpty()) o.addProperty("blockName", d.blockName());
            o.addProperty("kind", d.kind());
            o.addProperty("category", d.category());
            JsonArray posArr = Json.arr();
            for (BlockPos p : d.positions()) posArr.add(BlockInspector.posJson(p.getX(), p.getY(), p.getZ()));
            o.add("positions", posArr);
            JsonArray regArr = Json.arr();
            for (String rid : d.regionIds()) regArr.add(rid);
            o.add("regionIds", regArr);
            o.addProperty("distance", d.distance());
            if (d.facing() != null) o.addProperty("facing", d.facing());
            else o.add("facing", JsonNull.INSTANCE);
            JsonArray capArr = Json.arr();
            for (String cap : d.capabilities()) capArr.add(cap);
            o.add("capabilities", capArr);
            o.add("summary", d.summary());
            JsonArray adjArr = Json.arr();
            for (AdjacentDeviceInfo adj : d.adjacentDevices()) {
                JsonObject ao = Json.obj();
                ao.addProperty("direction", adj.direction());
                ao.add("position", BlockInspector.posJson(adj.position().getX(), adj.position().getY(), adj.position().getZ()));
                ao.addProperty("blockId", adj.blockId());
                if (adj.blockName() != null && !adj.blockName().isEmpty()) ao.addProperty("blockName", adj.blockName());
                ao.addProperty("relation", adj.relation());
                if (adj.linkType() != null) ao.addProperty("linkType", adj.linkType());
                adjArr.add(ao);
            }
            o.add("adjacentDevices", adjArr);
            if (d.partial()) o.addProperty("partial", true);
            if (d.crossesBoundary()) o.addProperty("crossesBoundary", true);
            if (d.unverified()) o.addProperty("unverified", true);
            if (d.unverifiedReason() != null) o.addProperty("unverifiedReason", d.unverifiedReason());
            if (d.hasUnverifiedDistinctViews()) o.addProperty("hasUnverifiedDistinctViews", true);
            if (d.exclusionReason() != null) o.addProperty("exclusionReason", d.exclusionReason());
            arr.add(o);
        }
        return arr;
    }

    private static JsonArray sourcesToJson(List<RawDeviceSnapshot> list) {
        JsonArray arr = Json.arr();
        for (RawDeviceSnapshot s : list) {
            JsonObject o = Json.obj();
            o.addProperty("sourceId", s.sourceId());
            o.addProperty("category", s.category());
            o.addProperty("blockId", s.blockId());
            if (s.blockName() != null && !s.blockName().isEmpty()) o.addProperty("blockName", s.blockName());
            o.addProperty("kind", s.kind());
            JsonArray posArr = Json.arr();
            for (BlockPos p : s.positions()) posArr.add(BlockInspector.posJson(p.getX(), p.getY(), p.getZ()));
            o.add("positions", posArr);
            JsonArray regArr = Json.arr();
            for (String rid : s.regionIds()) regArr.add(rid);
            o.add("regionIds", regArr);
            o.addProperty("distance", s.distance());
            o.addProperty("direction", s.direction());
            JsonArray itemArr = Json.arr();
            for (JsonObject it : s.items().values()) itemArr.add(it);
            o.add("items", itemArr);
            o.addProperty("totalSlots", s.totalSlots());
            o.addProperty("occupiedSlots", s.occupiedSlots());
            if (s.partial()) o.addProperty("partial", true);
            if (s.crossesBoundary()) o.addProperty("crossesBoundary", true);
            if (s.unverified()) o.addProperty("unverified", true);
            if (s.unverifiedReason() != null) o.addProperty("unverifiedReason", s.unverifiedReason());
            if (s.hasUnverifiedDistinctViews()) o.addProperty("hasUnverifiedDistinctViews", true);
            if (s.exclusionReason() != null) o.addProperty("exclusionReason", s.exclusionReason());
            arr.add(o);
        }
        return arr;
    }

    private static String nullSafe(String s) {
        return s == null ? "" : s;
    }
}
