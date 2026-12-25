package dev.mineagent.bridge.storage.ae2;

import appeng.api.config.AccessRestriction;
import appeng.api.config.Settings;
import appeng.api.crafting.IPatternDetails;
import appeng.api.implementations.blockentities.IChestOrDrive;
import appeng.api.networking.GridHelper;
import appeng.api.networking.IGrid;
import appeng.api.networking.IGridNode;
import appeng.api.networking.IInWorldGridNodeHost;
import appeng.api.networking.crafting.CraftingJobStatus;
import appeng.api.networking.crafting.ICraftingCPU;
import appeng.api.networking.crafting.ICraftingProvider;
import appeng.api.networking.crafting.ICraftingService;
import appeng.api.networking.energy.IEnergyService;
import appeng.api.networking.pathing.ControllerState;
import appeng.api.networking.pathing.IPathingService;
import appeng.api.networking.storage.IStorageService;
import appeng.api.parts.IPart;
import appeng.api.parts.IPartHost;
import appeng.api.stacks.AEFluidKey;
import appeng.api.stacks.AEItemKey;
import appeng.api.stacks.AEKey;
import appeng.api.stacks.GenericStack;
import appeng.api.stacks.KeyCounter;
import appeng.api.storage.AEKeyFilter;
import appeng.api.storage.IStorageProvider;
import appeng.api.storage.cells.CellState;
import appeng.blockentity.crafting.CraftingBlockEntity;
import appeng.crafting.execution.CraftingCpuLogic;
import appeng.crafting.pattern.AECraftingPattern;
import appeng.crafting.pattern.AEProcessingPattern;
import appeng.helpers.patternprovider.PatternProviderLogic;
import appeng.helpers.patternprovider.PatternProviderLogicHost;
import appeng.me.cluster.implementations.CraftingCPUCluster;
import appeng.parts.AEBasePart;
import appeng.parts.storagebus.StorageBusPart;
import net.neoforged.neoforge.capabilities.Capabilities;
import net.neoforged.neoforge.items.IItemHandler;
import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonNull;
import com.google.gson.JsonObject;
import dev.mineagent.bridge.BlockInspector;
import dev.mineagent.bridge.GameBridge;
import dev.mineagent.bridge.Json;
import dev.mineagent.bridge.RegionGeometry;
import dev.mineagent.bridge.storage.StorageNetworkApi;
import net.minecraft.core.BlockPos;
import net.minecraft.core.Direction;
import net.minecraft.core.registries.BuiltInRegistries;
import net.minecraft.core.registries.Registries;
import net.minecraft.resources.ResourceKey;
import net.minecraft.resources.ResourceLocation;
import net.minecraft.server.MinecraftServer;
import net.minecraft.server.level.ServerLevel;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.world.level.Level;
import net.minecraft.world.level.block.entity.BlockEntity;
import net.minecraft.world.level.chunk.LevelChunk;
import net.neoforged.fml.ModList;

import java.util.ArrayList;
import java.util.Comparator;
import java.util.HashSet;
import java.util.IdentityHashMap;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.regex.Pattern;

/**
 * AE2 read-only implementation of {@link StorageNetworkApi} (M10 discovery + M11 inventory snapshot).
 * Never force-loads chunks or invokes any AE2 write/crafting-submission APIs.
 */
public final class Ae2StorageNetworkApi implements StorageNetworkApi, dev.mineagent.bridge.pattern.PatternPlan.Backend {
    private static final int DEFAULT_NEARBY_RADIUS_XZ = 64;
    private static final int MAX_NEARBY_RADIUS_XZ = 128;
    private static final int MAX_SNAPSHOT_ENTRIES = 5000;
    private static final long JS_MAX_SAFE_INTEGER = 9_007_199_254_740_991L;
    private static final Pattern PROXY_TARGET_PATTERN = Pattern.compile(
            "controller|storage_controller|drawer_controller|me_interface|interface|storage_link",
            Pattern.CASE_INSENSITIVE);

    private record NodeLocation(String dimension, BlockPos pos) {}

    private record DiscoveredGrid(
            IGrid grid,
            Set<String> discoverySources,
            List<NodeLocation> sampleLocations
    ) {}

    private record DiscoveryPass(
            String discoveryMode,
            int requestedChunks,
            int loadedChunks,
            int unloadedChunks,
            boolean partialNetworkVisibility,
            IdentityHashMap<IGrid, DiscoveredGrid> discovered,
            List<IGrid> orderedGrids
    ) {}

    private record RawStackEntry(
            String kind, // "item" | "fluid" | "other"
            String keyType,
            String id,
            String displayName,
            String componentsKey,
            long amount
    ) {}

    private record RawInventorySnapshot(
            String discoveryMode,
            int dataRevision,
            int requestedChunks,
            int loadedChunks,
            int unloadedChunks,
            boolean partialNetworkVisibility,
            boolean truncatedByCap,
            double snapshotMs,
            List<JsonObject> networkMetaList,
            List<RawStackEntry> entries
    ) {}

    @Override
    public String networkKind() {
        return "ae2";
    }

    @Override
    public boolean available() {
        return ModList.get().isLoaded("ae2");
    }

    @Override
    public boolean isEquipmentIngredient(net.minecraft.world.item.crafting.Recipe<?> recipe, int slot) {
        return recipe instanceof appeng.recipes.handlers.InscriberRecipe inscriber
                && inscriber.getProcessType() == appeng.recipes.handlers.InscriberProcessType.INSCRIBE
                && (slot == 0 || slot == 2);
    }

    @Override
    public dev.mineagent.bridge.pattern.PatternPlan plan(
            ServerPlayer player,
            dev.mineagent.bridge.pattern.PatternOutputterEntity machine,
            JsonObject request
    ) {
        return Ae2PatternBackend.INSTANCE.plan(player, machine, request);
    }

    @Override
    public dev.mineagent.bridge.pattern.PatternPlan.Check check(
            ServerPlayer player,
            String networkId,
            dev.mineagent.bridge.pattern.PatternPlan.Step step
    ) {
        return Ae2PatternBackend.INSTANCE.check(player, networkId, step);
    }

    @Override
    public boolean samePattern(net.minecraft.world.item.ItemStack first, net.minecraft.world.item.ItemStack second, Level level) {
        return Ae2PatternBackend.INSTANCE.samePattern(first, second, level);
    }

    @Override
    public JsonObject listNetworks(JsonObject args) {
        return GameBridge.onServer(() -> listNetworksOnServer(args == null ? Json.obj() : args), 15000);
    }

    @Override
    public JsonObject readNetworkPatterns(JsonObject args) {
        long startNs = System.nanoTime();
        JsonObject safeArgs = args == null ? Json.obj() : args;
        return GameBridge.onServer(() -> readNetworkPatternsOnServer(safeArgs, startNs), 15000);
    }

    @Override
    public JsonObject readNetworkJobs(JsonObject args) {
        JsonObject safeArgs = args == null ? Json.obj() : args;
        return GameBridge.onServer(() -> readNetworkJobsOnServer(safeArgs), 15000);
    }

    @Override
    public JsonObject inspectBlock(ServerLevel level, BlockPos pos) {
        if (level == null || pos == null) return null;
        IInWorldGridNodeHost host = GridHelper.getNodeHost(level, pos);
        BlockEntity be = level.getBlockEntity(pos);
        if (host == null && !(be instanceof IChestOrDrive) && !(be instanceof PatternProviderLogicHost) && !(be instanceof CraftingBlockEntity)) {
            return null;
        }

        IGridNode primaryNode = null;
        if (host != null) {
            primaryNode = host.getGridNode(null);
            if (primaryNode == null) {
                for (Direction d : Direction.values()) {
                    primaryNode = host.getGridNode(d);
                    if (primaryNode != null) break;
                }
            }
        }

        JsonObject ae2 = Json.obj();
        if (primaryNode != null) {
            IGrid grid = primaryNode.getGrid();
            ae2.addProperty("online", primaryNode.isOnline());
            ae2.addProperty("powered", primaryNode.isPowered());
            ae2.addProperty("usedChannels", primaryNode.getUsedChannels());
            ae2.addProperty("maxChannels", primaryNode.getMaxChannels());
            if (grid != null) {
                NodeLocation piv = resolveNodeLocation(grid.getPivot());
                if (piv != null) {
                    ae2.addProperty("networkId", "ae2:" + piv.dimension() + ":" + piv.pos().getX() + "," + piv.pos().getY() + "," + piv.pos().getZ());
                }
            }
        }

        if (be instanceof IChestOrDrive drive) {
            JsonObject driveObj = Json.obj();
            driveObj.addProperty("powered", drive.isPowered());
            driveObj.addProperty("slotCount", drive.getCellCount());
            JsonArray cells = new JsonArray();
            for (int i = 0; i < drive.getCellCount(); i++) {
                JsonObject slot = Json.obj();
                slot.addProperty("slot", i);
                net.minecraft.world.item.Item cellItem = drive.getCellItem(i);
                slot.addProperty("itemId", cellItem != null ? BuiltInRegistries.ITEM.getKey(cellItem).toString() : null);
                CellState st = drive.getCellStatus(i);
                slot.addProperty("state", st != null ? st.name() : "ABSENT");
                var storageCell = drive.getOriginalCellInventory(i);
                if (storageCell != null) {
                    slot.addProperty("idleDrain", round2(storageCell.getIdleDrain()));
                    slot.addProperty("storedStacks", storageCell.getAvailableStacks().size());
                }
                cells.add(slot);
            }
            driveObj.add("slots", cells);
            ae2.add("drive", driveObj);
        }

        if (be instanceof PatternProviderLogicHost providerHost && providerHost.getLogic() != null) {
            PatternProviderLogic logic = providerHost.getLogic();
            JsonObject pObj = Json.obj();
            pObj.addProperty("priority", providerHost.getPriority());
            pObj.addProperty("blockingMode", logic.isBlocking());
            pObj.addProperty("patternCount", logic.getAvailablePatterns().size());
            if (providerHost.getTerminalGroup() != null && providerHost.getTerminalGroup().name() != null) {
                pObj.addProperty("name", providerHost.getTerminalGroup().name().getString());
            }
            ae2.add("patternProvider", pObj);
        }

        if (be instanceof CraftingBlockEntity cbe) {
            JsonObject cObj = Json.obj();
            cObj.addProperty("formed", cbe.isFormed());
            cObj.addProperty("powered", cbe.isPowered());
            cObj.addProperty("storageBytes", cbe.getStorageBytes());
            cObj.addProperty("acceleratorThreads", cbe.getAcceleratorThreads());
            CraftingCPUCluster cluster = cbe.getCluster();
            if (cluster != null) {
                cObj.addProperty("clusterStorage", cluster.getAvailableStorage());
                cObj.addProperty("clusterCoProcessors", cluster.getCoProcessors());
                cObj.addProperty("clusterBusy", cluster.isBusy());
            }
            ae2.add("craftingCpu", cObj);
        }

        if (host instanceof IPartHost partHost) {
            JsonArray partsArr = new JsonArray();
            for (Direction dir : Direction.values()) {
                IPart part = partHost.getPart(dir);
                if (part == null) continue;
                JsonObject partJson = Json.obj();
                partJson.addProperty("side", dir.getName());
                partJson.addProperty("partClass", part.getClass().getSimpleName());
                IGridNode pNode = part.getGridNode();
                if (pNode != null) {
                    partJson.addProperty("online", pNode.isOnline());
                    partJson.addProperty("powered", pNode.isPowered());
                    partJson.addProperty("usedChannels", pNode.getUsedChannels());
                    partJson.addProperty("maxChannels", pNode.getMaxChannels());
                }
                if (part instanceof StorageBusPart) {
                    JsonObject busJson = describeStorageBus(part, pNode != null ? pNode : primaryNode);
                    if (busJson != null) partJson.add("storageBus", busJson);
                }
                if (part instanceof PatternProviderLogicHost pHost && pHost.getLogic() != null) {
                    partJson.addProperty("patternCount", pHost.getLogic().getAvailablePatterns().size());
                    partJson.addProperty("blockingMode", pHost.getLogic().isBlocking());
                }
                partsArr.add(partJson);
            }
            if (partsArr.size() > 0) {
                ae2.add("parts", partsArr);
            }
        }

        return ae2;
    }

    @Override
    public JsonObject readNetworkInventory(JsonObject args) {
        long startNs = System.nanoTime();
        JsonObject safeArgs = args == null ? Json.obj() : args;
        int page = Math.max(0, Json.i(safeArgs, "page", 0));
        int limit = Math.max(1, Math.min(200, Json.i(safeArgs, "limit", 50)));

        // Fast read-only snapshot on server thread; sorting/aggregation/pagination run on worker thread.
        RawInventorySnapshot raw = GameBridge.onServer(() -> readInventorySnapshotOnServer(safeArgs), 15000);

        Map<String, RawStackEntry> mergedItems = new LinkedHashMap<>();
        Map<String, RawStackEntry> mergedFluids = new LinkedHashMap<>();
        Map<String, Long> otherCounts = new LinkedHashMap<>();
        Map<String, List<String>> otherSamples = new LinkedHashMap<>();

        for (RawStackEntry entry : raw.entries()) {
            if ("item".equals(entry.kind())) {
                String mapKey = entry.componentsKey() == null
                        ? entry.id()
                        : entry.id() + "#" + entry.componentsKey();
                mergedItems.merge(mapKey, entry, (a, b) -> new RawStackEntry(
                        a.kind(), a.keyType(), a.id(), a.displayName(), a.componentsKey(),
                        safeAddLong(a.amount(), b.amount())));
            } else if ("fluid".equals(entry.kind())) {
                mergedFluids.merge(entry.id(), entry, (a, b) -> new RawStackEntry(
                        a.kind(), a.keyType(), a.id(), a.displayName(), null,
                        safeAddLong(a.amount(), b.amount())));
            } else {
                otherCounts.merge(entry.keyType(), 1L, Long::sum);
                otherSamples.computeIfAbsent(entry.keyType(), k -> new ArrayList<>());
                List<String> samples = otherSamples.get(entry.keyType());
                if (samples.size() < 5) {
                    samples.add(entry.id() + " x" + entry.amount());
                }
            }
        }

        List<RawStackEntry> sortedItems = new ArrayList<>(mergedItems.values());
        sortedItems.sort(Comparator.comparingLong(RawStackEntry::amount).reversed()
                .thenComparing(RawStackEntry::id));

        int totalItems = sortedItems.size();
        int fromIdx = Math.min(page * limit, totalItems);
        int toIdx = Math.min(fromIdx + limit, totalItems);

        JsonArray itemsArr = new JsonArray();
        for (RawStackEntry item : sortedItems.subList(fromIdx, toIdx)) {
            JsonObject obj = Json.obj();
            obj.addProperty("itemId", item.id());
            obj.addProperty("count", item.amount());
            if (item.amount() > JS_MAX_SAFE_INTEGER) {
                obj.addProperty("countExact", Long.toString(item.amount()));
            }
            if (item.displayName() != null && !item.displayName().isBlank()) {
                obj.addProperty("displayName", item.displayName());
            }
            if (item.componentsKey() != null) {
                obj.addProperty("componentsKey", item.componentsKey());
            }
            itemsArr.add(obj);
        }

        List<RawStackEntry> sortedFluids = new ArrayList<>(mergedFluids.values());
        sortedFluids.sort(Comparator.comparingLong(RawStackEntry::amount).reversed()
                .thenComparing(RawStackEntry::id));
        JsonArray fluidsArr = new JsonArray();
        for (RawStackEntry fluid : sortedFluids) {
            JsonObject obj = Json.obj();
            obj.addProperty("fluidId", fluid.id());
            obj.addProperty("amount", fluid.amount());
            if (fluid.amount() > JS_MAX_SAFE_INTEGER) {
                obj.addProperty("amountExact", Long.toString(fluid.amount()));
            }
            if (fluid.displayName() != null && !fluid.displayName().isBlank()) {
                obj.addProperty("displayName", fluid.displayName());
            }
            fluidsArr.add(obj);
        }

        JsonArray otherSummaryArr = new JsonArray();
        for (Map.Entry<String, Long> e : otherCounts.entrySet()) {
            JsonObject obj = Json.obj();
            obj.addProperty("keyType", e.getKey());
            obj.addProperty("distinctKeys", e.getValue());
            JsonArray samples = new JsonArray();
            for (String s : otherSamples.getOrDefault(e.getKey(), List.of())) {
                samples.add(s);
            }
            obj.add("samples", samples);
            otherSummaryArr.add(obj);
        }

        JsonArray networksArr = new JsonArray();
        for (JsonObject meta : raw.networkMetaList()) {
            networksArr.add(meta);
        }

        double totalMs = Math.round(((System.nanoTime() - startNs) / 1_000_000.0) * 100.0) / 100.0;

        JsonObject pagination = Json.obj();
        pagination.addProperty("page", page);
        pagination.addProperty("pageSize", limit);
        pagination.addProperty("totalItems", totalItems);
        pagination.addProperty("hasMorePages", toIdx < totalItems);

        JsonObject coverage = Json.obj();
        coverage.addProperty("requestedChunks", raw.requestedChunks());
        coverage.addProperty("loadedChunks", raw.loadedChunks());
        coverage.addProperty("unloadedChunks", raw.unloadedChunks());
        coverage.addProperty("partialNetworkVisibility", raw.partialNetworkVisibility());
        coverage.addProperty("truncated", raw.truncatedByCap());
        coverage.addProperty("snapshotEntryCount", raw.entries().size());
        coverage.addProperty("snapshotCap", MAX_SNAPSHOT_ENTRIES);

        JsonObject stats = Json.obj();
        stats.addProperty("snapshotMs", raw.snapshotMs());
        stats.addProperty("totalMs", totalMs);

        JsonObject out = Json.obj();
        out.addProperty("networkKind", "ae2");
        out.addProperty("discoveryMode", raw.discoveryMode());
        out.addProperty("dataRevision", raw.dataRevision());
        out.add("networks", networksArr);
        out.add("items", itemsArr);
        out.add("fluids", fluidsArr);
        out.add("otherStacksSummary", otherSummaryArr);
        out.add("pagination", pagination);
        out.add("coverage", coverage);
        out.add("stats", stats);
        return out;
    }

    private RawInventorySnapshot readInventorySnapshotOnServer(JsonObject args) {
        MinecraftServer server = GameBridge.server();
        if (server.isPublished()) {
            throw new IllegalStateException("singleplayer world is open to LAN");
        }

        DiscoveryPass pass = discoverGridsOnServer(server, args);
        Set<String> targetNetworkIds = parseNetworkIdFilter(args);
        String itemIdFilter = Json.str(args, "itemId", null);
        if (itemIdFilter != null) itemIdFilter = itemIdFilter.trim();
        if (itemIdFilter != null && itemIdFilter.isEmpty()) itemIdFilter = null;

        String compKeyFilter = Json.str(args, "componentsKey", null);
        if (compKeyFilter != null) compKeyFilter = compKeyFilter.trim();
        if (compKeyFilter != null && compKeyFilter.isEmpty()) compKeyFilter = null;

        String queryFilter = Json.str(args, "query", null);
        if (queryFilter != null) queryFilter = queryFilter.trim().toLowerCase(Locale.ROOT);
        if (queryFilter != null && queryFilter.isEmpty()) queryFilter = null;

        long snapStartNs = System.nanoTime();
        List<RawStackEntry> entries = new ArrayList<>();
        List<JsonObject> networkMetaList = new ArrayList<>();
        boolean partialVisibility = pass.partialNetworkVisibility();
        boolean truncatedByCap = false;

        for (IGrid grid : pass.orderedGrids()) {
            DiscoveredGrid meta = pass.discovered().get(grid);
            NetworkEntryResult described = describeGrid(grid, meta);
            String networkId = described.json().get("networkId").getAsString();
            if (!targetNetworkIds.isEmpty() && !targetNetworkIds.contains(networkId)) {
                continue;
            }
            if (described.partialVisibility()) {
                partialVisibility = true;
            }
            networkMetaList.add(described.json());

            IStorageService storage = grid.getStorageService();
            if (storage == null) continue;
            KeyCounter counter = storage.getCachedInventory();
            if (counter == null) continue;

            for (AEKey key : counter.keySet()) {
                if (key == null) continue;
                long amount = counter.get(key);
                if (amount <= 0L) continue;

                if (key instanceof AEItemKey itemKey) {
                    String id = itemKey.getId().toString();
                    if (itemIdFilter != null && !itemIdFilter.equals(id)) continue;
                    String compKey = BlockInspector.componentsKey(itemKey.getReadOnlyStack());
                    if (compKeyFilter != null && !compKeyFilter.equals(compKey)) continue;
                    String displayName = itemKey.getDisplayName().getString();
                    if (queryFilter != null
                            && !id.toLowerCase(Locale.ROOT).contains(queryFilter)
                            && !displayName.toLowerCase(Locale.ROOT).contains(queryFilter)) {
                        continue;
                    }
                    if (entries.size() >= MAX_SNAPSHOT_ENTRIES) {
                        truncatedByCap = true;
                        break;
                    }
                    entries.add(new RawStackEntry("item", key.getType().getId().toString(), id, displayName, compKey, amount));
                } else if (key instanceof AEFluidKey fluidKey) {
                    if (itemIdFilter != null || compKeyFilter != null) continue;
                    String id = fluidKey.getId().toString();
                    String displayName = fluidKey.getDisplayName().getString();
                    if (queryFilter != null
                            && !id.toLowerCase(Locale.ROOT).contains(queryFilter)
                            && !displayName.toLowerCase(Locale.ROOT).contains(queryFilter)) {
                        continue;
                    }
                    if (entries.size() >= MAX_SNAPSHOT_ENTRIES) {
                        truncatedByCap = true;
                        break;
                    }
                    entries.add(new RawStackEntry("fluid", key.getType().getId().toString(), id, displayName, null, amount));
                } else {
                    if (itemIdFilter != null || compKeyFilter != null) continue;
                    String id = key.getId().toString();
                    String displayName = key.getDisplayName().getString();
                    if (queryFilter != null
                            && !id.toLowerCase(Locale.ROOT).contains(queryFilter)
                            && !displayName.toLowerCase(Locale.ROOT).contains(queryFilter)) {
                        continue;
                    }
                    if (entries.size() >= MAX_SNAPSHOT_ENTRIES) {
                        truncatedByCap = true;
                        break;
                    }
                    entries.add(new RawStackEntry("other", key.getType().getId().toString(), id, displayName, null, amount));
                }
            }
            if (truncatedByCap) break;
        }

        double snapshotMs = Math.round(((System.nanoTime() - snapStartNs) / 1_000_000.0) * 100.0) / 100.0;
        return new RawInventorySnapshot(
                pass.discoveryMode(),
                GameBridge.dataRevision(),
                pass.requestedChunks(),
                pass.loadedChunks(),
                pass.unloadedChunks(),
                partialVisibility,
                truncatedByCap,
                snapshotMs,
                networkMetaList,
                entries
        );
    }

    private JsonObject listNetworksOnServer(JsonObject args) {
        MinecraftServer server = GameBridge.server();
        if (server.isPublished()) {
            throw new IllegalStateException("singleplayer world is open to LAN");
        }

        DiscoveryPass pass = discoverGridsOnServer(server, args);
        boolean partialNetworkVisibility = pass.partialNetworkVisibility();

        JsonArray networksArr = new JsonArray();
        for (IGrid grid : pass.orderedGrids()) {
            DiscoveredGrid meta = pass.discovered().get(grid);
            NetworkEntryResult entry = describeGrid(grid, meta);
            if (entry.partialVisibility) {
                partialNetworkVisibility = true;
            }
            networksArr.add(entry.json);
        }

        JsonObject coverage = Json.obj();
        coverage.addProperty("requestedChunks", pass.requestedChunks());
        coverage.addProperty("loadedChunks", pass.loadedChunks());
        coverage.addProperty("unloadedChunks", pass.unloadedChunks());
        coverage.addProperty("partialNetworkVisibility", partialNetworkVisibility);

        JsonObject out = Json.obj();
        out.addProperty("networkKind", "ae2");
        out.addProperty("discoveryMode", pass.discoveryMode());
        out.addProperty("dataRevision", GameBridge.dataRevision());
        out.add("coverage", coverage);
        out.add("networks", networksArr);
        return out;
    }

    private record ProviderInfo(
            String networkId,
            NodeLocation pos,
            String name,
            String blockId,
            int priority,
            boolean blockingMode,
            JsonArray targets
    ) {}

    private JsonObject readNetworkPatternsOnServer(JsonObject args, long startNs) {
        MinecraftServer server = GameBridge.server();
        if (server.isPublished()) {
            throw new IllegalStateException("singleplayer world is open to LAN");
        }

        DiscoveryPass pass = discoverGridsOnServer(server, args);
        Set<String> targetNetworkIds = parseNetworkIdFilter(args);
        String outputFilter = Json.str(args, "outputItemId", null);
        if (outputFilter != null && outputFilter.isBlank()) outputFilter = null;
        String inputFilter = Json.str(args, "inputItemId", null);
        if (inputFilter != null && inputFilter.isBlank()) inputFilter = null;
        String kindFilter = Json.str(args, "patternKind", null);
        if (kindFilter != null && kindFilter.isBlank()) kindFilter = null;
        int page = Math.max(0, Json.i(args, "page", 0));
        int limit = Math.max(1, Math.min(200, Json.i(args, "limit", 50)));

        List<JsonObject> allPatterns = new ArrayList<>();
        Map<String, List<JsonObject>> byPrimaryOutput = new LinkedHashMap<>();
        boolean partialVisibility = pass.partialNetworkVisibility();

        for (IGrid grid : pass.orderedGrids()) {
            DiscoveredGrid meta = pass.discovered().get(grid);
            NetworkEntryResult described = describeGrid(grid, meta);
            String networkId = described.json().get("networkId").getAsString();
            if (!targetNetworkIds.isEmpty() && !targetNetworkIds.contains(networkId)) continue;
            if (described.partialVisibility()) partialVisibility = true;

            Set<IPatternDetails> seenInGrid = java.util.Collections.newSetFromMap(new IdentityHashMap<>());
            Set<Object> visitedOwners = CollectionsIdentitySet();

            for (IGridNode node : grid.getNodes()) {
                Object owner = node.getOwner();
                if (owner == null || !visitedOwners.add(owner)) continue;
                ProviderInfo pInfo = extractProviderInfo(server, networkId, owner, node);
                if (pInfo == null) continue;

                List<IPatternDetails> providerPatterns = null;
                if (owner instanceof PatternProviderLogicHost host && host.getLogic() != null) {
                    providerPatterns = host.getLogic().getAvailablePatterns();
                } else if (owner instanceof ICraftingProvider cp) {
                    providerPatterns = cp.getAvailablePatterns();
                }
                if (providerPatterns == null) continue;

                for (IPatternDetails pat : providerPatterns) {
                    if (pat == null) continue;
                    seenInGrid.add(pat);
                    JsonObject patObj = serializePattern(pat, pInfo);
                    if (!matchesPatternFilters(patObj, outputFilter, inputFilter, kindFilter)) continue;
                    allPatterns.add(patObj);
                    String primaryOutKey = Json.str(patObj, "primaryOutputKey", null);
                    if (primaryOutKey != null) {
                        byPrimaryOutput.computeIfAbsent(primaryOutKey, k -> new ArrayList<>()).add(patObj);
                    }
                }
            }

            ICraftingService crafting = grid.getCraftingService();
            if (crafting != null) {
                for (AEKey key : crafting.getCraftables(AEKeyFilter.none())) {
                    for (IPatternDetails pat : crafting.getCraftingFor(key)) {
                        if (pat == null || !seenInGrid.add(pat)) continue;
                        JsonObject patObj = serializePattern(pat, new ProviderInfo(
                                networkId, null, null, null, 0, false, new JsonArray()));
                        if (!matchesPatternFilters(patObj, outputFilter, inputFilter, kindFilter)) continue;
                        allPatterns.add(patObj);
                        String primaryOutKey = Json.str(patObj, "primaryOutputKey", null);
                        if (primaryOutKey != null) {
                            byPrimaryOutput.computeIfAbsent(primaryOutKey, k -> new ArrayList<>()).add(patObj);
                        }
                    }
                }
            }
        }

        JsonArray duplicatePatterns = new JsonArray();
        for (Map.Entry<String, List<JsonObject>> e : byPrimaryOutput.entrySet()) {
            if (e.getValue().size() > 1) {
                JsonObject dup = Json.obj();
                dup.addProperty("outputKey", e.getKey());
                dup.addProperty("count", e.getValue().size());
                JsonArray locs = new JsonArray();
                for (JsonObject p : e.getValue()) {
                    if (p.has("providerPos") && !p.get("providerPos").isJsonNull()) {
                        locs.add(p.get("providerPos"));
                    }
                }
                dup.add("providerPositions", locs);
                duplicatePatterns.add(dup);
            }
        }

        int totalPatterns = allPatterns.size();
        int fromIdx = Math.min(page * limit, totalPatterns);
        int toIdx = Math.min(fromIdx + limit, totalPatterns);
        JsonArray pageArr = new JsonArray();
        for (JsonObject p : allPatterns.subList(fromIdx, toIdx)) {
            pageArr.add(p);
        }

        double patternsMs = Math.round(((System.nanoTime() - startNs) / 1_000_000.0) * 100.0) / 100.0;

        JsonObject pagination = Json.obj();
        pagination.addProperty("page", page);
        pagination.addProperty("pageSize", limit);
        pagination.addProperty("totalPatterns", totalPatterns);
        pagination.addProperty("hasMorePages", toIdx < totalPatterns);

        JsonObject coverage = Json.obj();
        coverage.addProperty("requestedChunks", pass.requestedChunks());
        coverage.addProperty("loadedChunks", pass.loadedChunks());
        coverage.addProperty("unloadedChunks", pass.unloadedChunks());
        coverage.addProperty("partialNetworkVisibility", partialVisibility);

        JsonObject out = Json.obj();
        out.addProperty("networkKind", "ae2");
        out.addProperty("discoveryMode", pass.discoveryMode());
        out.addProperty("dataRevision", GameBridge.dataRevision());
        out.add("patterns", pageArr);
        out.add("duplicatePatterns", duplicatePatterns);
        out.add("pagination", pagination);
        out.add("coverage", coverage);
        out.addProperty("patternsMs", patternsMs);
        return out;
    }

    private JsonObject readNetworkJobsOnServer(JsonObject args) {
        MinecraftServer server = GameBridge.server();
        if (server.isPublished()) {
            throw new IllegalStateException("singleplayer world is open to LAN");
        }

        DiscoveryPass pass = discoverGridsOnServer(server, args);
        Set<String> targetNetworkIds = parseNetworkIdFilter(args);
        boolean partialVisibility = pass.partialNetworkVisibility();

        JsonArray cpusArr = new JsonArray();
        JsonArray suspectPositions = new JsonArray();
        Set<String> seenSuspectKeys = new HashSet<>();

        for (IGrid grid : pass.orderedGrids()) {
            DiscoveredGrid meta = pass.discovered().get(grid);
            NetworkEntryResult described = describeGrid(grid, meta);
            String networkId = described.json().get("networkId").getAsString();
            if (!targetNetworkIds.isEmpty() && !targetNetworkIds.contains(networkId)) continue;
            if (described.partialVisibility()) partialVisibility = true;

            // Index pattern outputs -> providers for root-cause suspect machine lookup
            Map<String, List<ProviderInfo>> outputToProviders = new LinkedHashMap<>();
            Set<Object> visitedOwners = CollectionsIdentitySet();
            for (IGridNode node : grid.getNodes()) {
                Object owner = node.getOwner();
                if (owner == null || !visitedOwners.add(owner)) continue;
                ProviderInfo pInfo = extractProviderInfo(server, networkId, owner, node);
                if (pInfo == null) continue;
                List<IPatternDetails> providerPatterns = null;
                if (owner instanceof PatternProviderLogicHost host && host.getLogic() != null) {
                    providerPatterns = host.getLogic().getAvailablePatterns();
                } else if (owner instanceof ICraftingProvider cp) {
                    providerPatterns = cp.getAvailablePatterns();
                }
                if (providerPatterns == null) continue;
                for (IPatternDetails pat : providerPatterns) {
                    if (pat == null) continue;
                    for (GenericStack gs : pat.getOutputs()) {
                        if (gs == null || gs.what() == null) continue;
                        String k = aeKeyUniqueKey(gs.what());
                        outputToProviders.computeIfAbsent(k, x -> new ArrayList<>()).add(pInfo);
                    }
                }
            }

            ICraftingService crafting = grid.getCraftingService();
            if (crafting == null) continue;

            int idx = 0;
            for (ICraftingCPU cpu : crafting.getCpus()) {
                idx++;
                JsonObject cpuObj = Json.obj();
                cpuObj.addProperty("networkId", networkId);
                cpuObj.addProperty("cpuIndex", idx);
                cpuObj.addProperty("name", cpu.getName() != null ? cpu.getName().getString() : ("CPU #" + idx));
                cpuObj.addProperty("availableStorage", cpu.getAvailableStorage());
                cpuObj.addProperty("coProcessors", cpu.getCoProcessors());
                cpuObj.addProperty("selectionMode", cpu.getSelectionMode() != null ? cpu.getSelectionMode().name() : "ANY");
                cpuObj.addProperty("busy", cpu.isBusy());

                CraftingJobStatus job = cpu.getJobStatus();
                if (job != null && job.crafting() != null && job.crafting().what() != null) {
                    JsonObject jobObj = Json.obj();
                    jobObj.add("target", serializeGenericStack(job.crafting()));
                    jobObj.addProperty("totalItems", job.totalItems());
                    jobObj.addProperty("progress", job.progress());
                    jobObj.addProperty("elapsedSeconds", Math.round((job.elapsedTimeNanos() / 1_000_000_000.0) * 100.0) / 100.0);
                    cpuObj.add("job", jobObj);
                } else {
                    cpuObj.add("job", JsonNull.INSTANCE);
                }

                if (cpu instanceof CraftingCPUCluster cluster && cluster.craftingLogic != null) {
                    CraftingCpuLogic logic = cluster.craftingLogic;
                    boolean cantStore = logic.isCantStoreItems();
                    boolean suspended = logic.isJobSuspended();
                    long lastModTick = logic.getLastModifiedOnTick();
                    long currentTick = cluster.getLevel() != null ? cluster.getLevel().getGameTime() : server.getTickCount();
                    double stalledSeconds = cpu.isBusy() && currentTick >= lastModTick
                            ? Math.round(((currentTick - lastModTick) / 20.0) * 100.0) / 100.0
                            : 0.0;

                    cpuObj.addProperty("cantStoreItems", cantStore);
                    cpuObj.addProperty("suspended", suspended);
                    cpuObj.addProperty("stalledSeconds", stalledSeconds);

                    Set<AEKey> waitingKeys = new LinkedHashSet<>();
                    logic.getAllWaitingFor(waitingKeys);
                    JsonArray waitingArr = new JsonArray();
                    JsonArray pendingArr = new JsonArray();

                    for (AEKey wk : waitingKeys) {
                        if (wk == null) continue;
                        long wAmt = logic.getWaitingFor(wk);
                        long pAmt = logic.getPendingOutputs(wk);
                        if (wAmt > 0) {
                            JsonObject wObj = serializeAeKeyWithAmount(wk, wAmt);
                            List<ProviderInfo> matchingProviders = outputToProviders.getOrDefault(aeKeyUniqueKey(wk), List.of());
                            JsonArray providersArr = new JsonArray();
                            for (ProviderInfo pInfo : matchingProviders) {
                                JsonObject pJson = Json.obj();
                                if (pInfo.pos() != null) {
                                    pJson.add("providerPos", posWithDim(pInfo.pos().dimension(), pInfo.pos().pos()));
                                    String sk = pInfo.pos().dimension() + ":" + pInfo.pos().pos().getX() + "," + pInfo.pos().pos().getY() + "," + pInfo.pos().pos().getZ();
                                    if (seenSuspectKeys.add(sk)) {
                                        JsonObject susp = posWithDim(pInfo.pos().dimension(), pInfo.pos().pos());
                                        susp.addProperty("reason", "waiting_for:" + wk.getId());
                                        if (pInfo.name() != null) susp.addProperty("label", pInfo.name());
                                        suspectPositions.add(susp);
                                    }
                                }
                                if (pInfo.name() != null) pJson.addProperty("providerName", pInfo.name());
                                pJson.add("targets", pInfo.targets());
                                providersArr.add(pJson);
                            }
                            wObj.add("providers", providersArr);
                            waitingArr.add(wObj);
                        }
                        if (pAmt > 0) {
                            pendingArr.add(serializeAeKeyWithAmount(wk, pAmt));
                        }
                    }
                    cpuObj.add("waitingFor", waitingArr);
                    cpuObj.add("pendingOutputs", pendingArr);
                } else {
                    cpuObj.addProperty("cantStoreItems", false);
                    cpuObj.addProperty("suspended", false);
                    cpuObj.addProperty("stalledSeconds", 0.0);
                    cpuObj.add("waitingFor", new JsonArray());
                    cpuObj.add("pendingOutputs", new JsonArray());
                }
                cpusArr.add(cpuObj);
            }
        }

        JsonObject coverage = Json.obj();
        coverage.addProperty("requestedChunks", pass.requestedChunks());
        coverage.addProperty("loadedChunks", pass.loadedChunks());
        coverage.addProperty("unloadedChunks", pass.unloadedChunks());
        coverage.addProperty("partialNetworkVisibility", partialVisibility);

        JsonObject out = Json.obj();
        out.addProperty("networkKind", "ae2");
        out.addProperty("discoveryMode", pass.discoveryMode());
        out.addProperty("dataRevision", GameBridge.dataRevision());
        out.add("cpus", cpusArr);
        out.add("suspectPositions", suspectPositions);
        out.add("coverage", coverage);
        return out;
    }

    private static ProviderInfo extractProviderInfo(MinecraftServer server, String networkId, Object owner, IGridNode node) {
        if (!(owner instanceof PatternProviderLogicHost) && !(owner instanceof ICraftingProvider)) {
            return null;
        }
        NodeLocation loc = resolveNodeLocation(node);
        String name = null;
        String blockId = null;
        int priority = 0;
        boolean blocking = false;
        JsonArray targets = new JsonArray();

        if (loc != null) {
            ServerLevel lvl = resolveDimensionOrNull(server, loc.dimension());
            if (lvl != null) {
                LevelChunk chunk = lvl.getChunkSource().getChunkNow(loc.pos().getX() >> 4, loc.pos().getZ() >> 4);
                if (chunk != null) {
                    blockId = BuiltInRegistries.BLOCK.getKey(chunk.getBlockState(loc.pos()).getBlock()).toString();
                }
            }
        }

        if (owner instanceof PatternProviderLogicHost host) {
            priority = host.getPriority();
            if (host.getTerminalGroup() != null && host.getTerminalGroup().name() != null) {
                name = host.getTerminalGroup().name().getString();
            }
            PatternProviderLogic logic = host.getLogic();
            if (logic != null) {
                blocking = logic.isBlocking();
            }
            if (loc != null && host.getTargets() != null) {
                ServerLevel lvl = resolveDimensionOrNull(server, loc.dimension());
                for (Direction dir : host.getTargets()) {
                    BlockPos tPos = loc.pos().relative(dir);
                    JsonObject tObj = posWithDim(loc.dimension(), tPos);
                    tObj.addProperty("side", dir.getName());
                    if (lvl != null) {
                        LevelChunk tChunk = lvl.getChunkSource().getChunkNow(tPos.getX() >> 4, tPos.getZ() >> 4);
                        if (tChunk != null) {
                            tObj.addProperty("targetLoaded", true);
                            tObj.addProperty("targetBlockId",
                                    BuiltInRegistries.BLOCK.getKey(tChunk.getBlockState(tPos).getBlock()).toString());
                            IItemHandler handler = lvl.getCapability(Capabilities.ItemHandler.BLOCK, tPos, dir.getOpposite());
                            if (handler != null) {
                                int occupied = 0;
                                for (int s = 0; s < handler.getSlots(); s++) {
                                    if (!handler.getStackInSlot(s).isEmpty()) occupied++;
                                }
                                tObj.addProperty("targetTotalSlots", handler.getSlots());
                                tObj.addProperty("targetOccupiedSlots", occupied);
                            }
                        } else {
                            tObj.addProperty("targetLoaded", false);
                        }
                    }
                    targets.add(tObj);
                }
            }
        } else if (owner instanceof ICraftingProvider cp) {
            priority = cp.getPatternPriority();
        }

        return new ProviderInfo(networkId, loc, name, blockId, priority, blocking, targets);
    }

    private static JsonObject serializePattern(IPatternDetails pat, ProviderInfo pInfo) {
        String kind;
        boolean canSubstitute = false;
        boolean canSubstituteFluids = false;
        if (pat instanceof AECraftingPattern cp) {
            kind = "crafting";
            canSubstitute = cp.canSubstitute();
            canSubstituteFluids = cp.canSubstituteFluids();
        } else if (pat instanceof AEProcessingPattern) {
            kind = "processing";
        } else {
            String simple = pat.getClass().getSimpleName().toLowerCase(Locale.ROOT);
            if (simple.contains("smithing")) kind = "smithing";
            else if (simple.contains("stonecutting")) kind = "stonecutting";
            else kind = "other";
        }

        JsonArray inputsArr = new JsonArray();
        if (pat.getInputs() != null) {
            for (IPatternDetails.IInput in : pat.getInputs()) {
                if (in == null) continue;
                GenericStack[] possible = in.getPossibleInputs();
                if (possible == null || possible.length == 0 || possible[0] == null) continue;
                long mult = Math.max(1L, in.getMultiplier());
                GenericStack primary = possible[0];
                JsonObject inObj = serializeGenericStack(new GenericStack(primary.what(), primary.amount() * mult));
                if (possible.length > 1) {
                    JsonArray alts = new JsonArray();
                    for (GenericStack alt : possible) {
                        if (alt != null && alt.what() != null) {
                            alts.add(alt.what().getId().toString());
                        }
                    }
                    inObj.add("candidates", alts);
                }
                inputsArr.add(inObj);
            }
        }

        JsonArray outputsArr = new JsonArray();
        String primaryOutputKey = null;
        if (pat.getOutputs() != null) {
            for (GenericStack out : pat.getOutputs()) {
                if (out == null || out.what() == null) continue;
                outputsArr.add(serializeGenericStack(out));
                if (primaryOutputKey == null) {
                    primaryOutputKey = aeKeyUniqueKey(out.what());
                }
            }
        }

        JsonObject obj = Json.obj();
        obj.addProperty("networkId", pInfo.networkId());
        obj.addProperty("patternKind", kind);
        obj.addProperty("patternClass", pat.getClass().getSimpleName());
        if (pat instanceof AECraftingPattern) {
            obj.addProperty("canSubstitute", canSubstitute);
            obj.addProperty("canSubstituteFluids", canSubstituteFluids);
        }
        if (primaryOutputKey != null) {
            obj.addProperty("primaryOutputKey", primaryOutputKey);
        }
        obj.add("inputs", inputsArr);
        obj.add("outputs", outputsArr);
        if (pInfo.pos() != null) {
            obj.add("providerPos", posWithDim(pInfo.pos().dimension(), pInfo.pos().pos()));
        } else {
            obj.add("providerPos", JsonNull.INSTANCE);
        }
        if (pInfo.name() != null) obj.addProperty("providerName", pInfo.name());
        if (pInfo.blockId() != null) obj.addProperty("providerBlockId", pInfo.blockId());
        obj.addProperty("priority", pInfo.priority());
        obj.addProperty("blockingMode", pInfo.blockingMode());
        obj.add("targets", pInfo.targets());
        return obj;
    }

    private static boolean matchesPatternFilters(
            JsonObject patObj,
            String outputFilter,
            String inputFilter,
            String kindFilter
    ) {
        if (kindFilter != null && !kindFilter.equalsIgnoreCase(Json.str(patObj, "patternKind", ""))) {
            return false;
        }
        if (outputFilter != null) {
            boolean matched = false;
            for (JsonElement el : patObj.getAsJsonArray("outputs")) {
                JsonObject o = el.getAsJsonObject();
                if (outputFilter.equals(Json.str(o, "itemId", "")) || outputFilter.equals(Json.str(o, "fluidId", ""))) {
                    matched = true;
                    break;
                }
            }
            if (!matched) return false;
        }
        if (inputFilter != null) {
            boolean matched = false;
            for (JsonElement el : patObj.getAsJsonArray("inputs")) {
                JsonObject o = el.getAsJsonObject();
                if (inputFilter.equals(Json.str(o, "itemId", "")) || inputFilter.equals(Json.str(o, "fluidId", ""))) {
                    matched = true;
                    break;
                }
            }
            if (!matched) return false;
        }
        return true;
    }

    private static JsonObject serializeGenericStack(GenericStack gs) {
        return serializeAeKeyWithAmount(gs.what(), gs.amount());
    }

    private static JsonObject serializeAeKeyWithAmount(AEKey key, long amount) {
        JsonObject obj = Json.obj();
        if (key instanceof AEItemKey itemKey) {
            obj.addProperty("kind", "item");
            obj.addProperty("itemId", itemKey.getId().toString());
            String compKey = BlockInspector.componentsKey(itemKey.getReadOnlyStack());
            if (compKey != null) obj.addProperty("componentsKey", compKey);
        } else if (key instanceof AEFluidKey fluidKey) {
            obj.addProperty("kind", "fluid");
            obj.addProperty("fluidId", fluidKey.getId().toString());
        } else {
            obj.addProperty("kind", key.getType().getId().toString());
            obj.addProperty("id", key.getId().toString());
        }
        obj.addProperty("count", amount);
        if (amount > JS_MAX_SAFE_INTEGER) {
            obj.addProperty("countExact", Long.toString(amount));
        }
        obj.addProperty("displayName", key.getDisplayName().getString());
        return obj;
    }

    private static String aeKeyUniqueKey(AEKey key) {
        if (key instanceof AEItemKey itemKey) {
            String compKey = BlockInspector.componentsKey(itemKey.getReadOnlyStack());
            return compKey == null ? itemKey.getId().toString() : itemKey.getId().toString() + "#" + compKey;
        }
        return key.getId().toString();
    }

    private static ServerLevel resolveDimensionOrNull(MinecraftServer server, String dimension) {
        ResourceLocation rl = ResourceLocation.tryParse(dimension);
        if (rl == null) return null;
        return server.getLevel(ResourceKey.create(Registries.DIMENSION, rl));
    }

    private DiscoveryPass discoverGridsOnServer(MinecraftServer server, JsonObject args) {
        String playerName = Json.str(args, "player", null);
        ServerPlayer player = GameBridge.player(playerName);
        String defaultDimension = player.level().dimension().location().toString();

        boolean hasAnchor = args.has("x") || args.has("y") || args.has("z");
        List<RegionGeometry> regions = parseRegions(args.get("regions"));

        IdentityHashMap<IGrid, DiscoveredGrid> discovered = new IdentityHashMap<>();
        List<IGrid> orderedGrids = new ArrayList<>();

        int requestedChunks = 0;
        int loadedChunks = 0;
        int unloadedChunks = 0;
        boolean partialNetworkVisibility = false;
        String discoveryMode;

        if (hasAnchor) {
            if (!args.has("x") || !args.has("y") || !args.has("z")) {
                throw new IllegalArgumentException("x, y, and z must all be provided together for anchor discovery");
            }
            discoveryMode = "anchor";
            int x = args.get("x").getAsInt();
            int y = args.get("y").getAsInt();
            int z = args.get("z").getAsInt();
            String dim = Json.str(args, "dimension", defaultDimension);
            if (dim == null || dim.isBlank()) dim = defaultDimension;
            ServerLevel level = resolveDimension(server, dim);
            BlockPos anchorPos = new BlockPos(x, y, z);
            requestedChunks = 1;
            LevelChunk chunk = level.getChunkSource().getChunkNow(anchorPos.getX() >> 4, anchorPos.getZ() >> 4);
            if (chunk == null) {
                unloadedChunks = 1;
                partialNetworkVisibility = true;
            } else {
                loadedChunks = 1;
                collectAtPos(level, dim, anchorPos, "anchor", discovered, orderedGrids);
            }
        } else if (!regions.isEmpty()) {
            discoveryMode = "regions";
            for (RegionGeometry region : regions) {
                ServerLevel level = resolveDimension(server, region.dimension());
                int cMinX = region.chunkMinX();
                int cMaxX = region.chunkMaxX();
                int cMinZ = region.chunkMinZ();
                int cMaxZ = region.chunkMaxZ();
                for (int cx = cMinX; cx <= cMaxX; cx++) {
                    for (int cz = cMinZ; cz <= cMaxZ; cz++) {
                        requestedChunks++;
                        LevelChunk chunk = level.getChunkSource().getChunkNow(cx, cz);
                        if (chunk == null) {
                            unloadedChunks++;
                            partialNetworkVisibility = true;
                            continue;
                        }
                        loadedChunks++;
                        for (BlockEntity be : chunk.getBlockEntities().values()) {
                            BlockPos pos = be.getBlockPos();
                            if (!region.contains(pos)) continue;
                            collectAtPos(level, region.dimension(), pos, "region:" + region.id(), discovered, orderedGrids);
                        }
                    }
                }
            }
        } else {
            discoveryMode = "nearby";
            int radiusXZ = Math.max(1, Math.min(MAX_NEARBY_RADIUS_XZ, Json.i(args, "radiusXZ", DEFAULT_NEARBY_RADIUS_XZ)));
            ServerLevel level = player.serverLevel();
            String dim = level.dimension().location().toString();
            BlockPos origin = player.blockPosition();
            int cMinX = (origin.getX() - radiusXZ) >> 4;
            int cMaxX = (origin.getX() + radiusXZ) >> 4;
            int cMinZ = (origin.getZ() - radiusXZ) >> 4;
            int cMaxZ = (origin.getZ() + radiusXZ) >> 4;
            for (int cx = cMinX; cx <= cMaxX; cx++) {
                for (int cz = cMinZ; cz <= cMaxZ; cz++) {
                    requestedChunks++;
                    LevelChunk chunk = level.getChunkSource().getChunkNow(cx, cz);
                    if (chunk == null) {
                        unloadedChunks++;
                        partialNetworkVisibility = true;
                        continue;
                    }
                    loadedChunks++;
                    for (BlockEntity be : chunk.getBlockEntities().values()) {
                        BlockPos pos = be.getBlockPos();
                        if (Math.abs(pos.getX() - origin.getX()) > radiusXZ
                                || Math.abs(pos.getZ() - origin.getZ()) > radiusXZ) {
                            continue;
                        }
                        collectAtPos(level, dim, pos, "nearby", discovered, orderedGrids);
                    }
                }
            }
        }

        return new DiscoveryPass(discoveryMode, requestedChunks, loadedChunks, unloadedChunks, partialNetworkVisibility, discovered, orderedGrids);
    }

    private record NetworkEntryResult(JsonObject json, boolean partialVisibility) {}

    static String currentNetworkId(IGrid grid) {
        NodeLocation pivot = resolveNodeLocation(grid.getPivot());
        if (pivot == null) return null;
        return "ae2:" + pivot.dimension() + ":" + pivot.pos().getX() + "," + pivot.pos().getY() + "," + pivot.pos().getZ();
    }

    private static NetworkEntryResult describeGrid(IGrid grid, DiscoveredGrid meta) {
        NodeLocation pivotLoc = resolveNodeLocation(grid.getPivot());
        if (pivotLoc == null && !meta.sampleLocations().isEmpty()) {
            pivotLoc = meta.sampleLocations().get(0);
        }
        String networkId = pivotLoc != null
                ? "ae2:" + pivotLoc.dimension() + ":" + pivotLoc.pos().getX() + "," + pivotLoc.pos().getY() + "," + pivotLoc.pos().getZ()
                : "ae2:ephemeral:" + System.identityHashCode(grid);

        IEnergyService energy = grid.getEnergyService();
        IPathingService pathing = grid.getPathingService();
        ICraftingService crafting = grid.getCraftingService();

        int driveCount = 0;
        int storageBusCount = 0;
        int patternProviderCount = 0;
        int unloadedNodes = 0;
        JsonArray storageBuses = new JsonArray();
        Set<Object> countedOwners = CollectionsIdentitySet();

        for (IGridNode node : grid.getNodes()) {
            NodeLocation loc = resolveNodeLocation(node);
            if (loc != null && node.getLevel() != null) {
                LevelChunk c = node.getLevel().getChunkSource().getChunkNow(loc.pos().getX() >> 4, loc.pos().getZ() >> 4);
                if (c == null) {
                    unloadedNodes++;
                }
            }
            Object owner = node.getOwner();
            if (owner == null || !countedOwners.add(owner)) continue;

            if (owner instanceof IChestOrDrive) {
                driveCount++;
            }
            boolean isStorageBus = (owner instanceof StorageBusPart)
                    || (owner instanceof IStorageProvider && owner instanceof IPart);
            if (isStorageBus) {
                storageBusCount++;
                JsonObject busJson = describeStorageBus(owner, node);
                if (busJson != null) {
                    storageBuses.add(busJson);
                }
            }
            if (owner instanceof PatternProviderLogicHost || owner instanceof ICraftingProvider) {
                patternProviderCount++;
            }
        }

        boolean partialVisibility = unloadedNodes > 0;

        JsonObject net = Json.obj();
        net.addProperty("networkId", networkId);
        net.addProperty("networkKind", "ae2");
        if (pivotLoc != null) {
            net.add("pivot", posWithDim(pivotLoc.dimension(), pivotLoc.pos()));
        } else {
            net.add("pivot", JsonNull.INSTANCE);
        }

        JsonObject energyObj = Json.obj();
        if (energy != null) {
            energyObj.addProperty("powered", energy.isNetworkPowered());
            energyObj.addProperty("storedPower", round2(energy.getStoredPower()));
            energyObj.addProperty("maxStoredPower", round2(energy.getMaxStoredPower()));
            energyObj.addProperty("avgPowerUsage", round2(energy.getAvgPowerUsage()));
            energyObj.addProperty("avgPowerInjection", round2(energy.getAvgPowerInjection()));
            energyObj.addProperty("idlePowerUsage", round2(energy.getIdlePowerUsage()));
        }
        net.add("energy", energyObj);

        JsonObject pathingObj = Json.obj();
        if (pathing != null) {
            ControllerState state = pathing.getControllerState();
            pathingObj.addProperty("booting", pathing.isNetworkBooting());
            pathingObj.addProperty("controllerState", state != null ? state.name() : "UNKNOWN");
            pathingObj.addProperty("channelMode", pathing.getChannelMode() != null ? pathing.getChannelMode().name() : "UNKNOWN");
            pathingObj.addProperty("usedChannels", pathing.getUsedChannels());
        }
        net.add("pathing", pathingObj);

        JsonObject summary = Json.obj();
        summary.addProperty("nodeCount", grid.size());
        summary.addProperty("unloadedNodes", unloadedNodes);
        summary.addProperty("driveCount", driveCount);
        summary.addProperty("storageBusCount", storageBusCount);
        summary.addProperty("patternProviderCount", patternProviderCount);
        summary.addProperty("craftingCpuCount", crafting != null ? crafting.getCpus().size() : 0);
        net.add("summary", summary);

        net.add("storageBuses", storageBuses);

        JsonArray sourcesArr = new JsonArray();
        for (String src : meta.discoverySources()) {
            sourcesArr.add(src);
        }
        net.add("discoverySources", sourcesArr);
        net.addProperty("partialNetworkVisibility", partialVisibility);
        return new NetworkEntryResult(net, partialVisibility);
    }

    private static JsonObject describeStorageBus(Object owner, IGridNode node) {
        if (!(owner instanceof IPart part)) return null;
        BlockEntity hostBe = null;
        Direction side = null;
        if (owner instanceof AEBasePart basePart) {
            hostBe = basePart.getBlockEntity();
            side = basePart.getSide();
        }
        if (hostBe == null) return null;

        BlockPos busPos = hostBe.getBlockPos();
        Level level = hostBe.getLevel();
        String dim = level != null ? level.dimension().location().toString()
                : (node.getLevel() != null ? node.getLevel().dimension().location().toString() : "unknown");

        JsonObject bus = Json.obj();
        bus.add("busPos", posWithDim(dim, busPos));
        bus.addProperty("side", side != null ? side.getName() : "unknown");
        bus.addProperty("online", node.isOnline());

        if (owner instanceof StorageBusPart sbp) {
            bus.addProperty("priority", sbp.getPriority());
            AccessRestriction access = sbp.getConfigManager().getSetting(Settings.ACCESS);
            bus.addProperty("accessMode", access != null ? access.name() : "READ_WRITE");
        } else {
            bus.addProperty("accessMode", "READ_WRITE");
        }

        if (side != null && level instanceof ServerLevel serverLevel) {
            BlockPos targetPos = busPos.relative(side);
            bus.add("targetPos", posWithDim(dim, targetPos));
            LevelChunk targetChunk = serverLevel.getChunkSource().getChunkNow(targetPos.getX() >> 4, targetPos.getZ() >> 4);
            if (targetChunk != null) {
                String targetBlockId = BuiltInRegistries.BLOCK.getKey(targetChunk.getBlockState(targetPos).getBlock()).toString();
                bus.addProperty("targetBlockId", targetBlockId);
                bus.addProperty("targetLoaded", true);
                bus.addProperty("targetIsProxyController", PROXY_TARGET_PATTERN.matcher(targetBlockId).find());
            } else {
                bus.add("targetBlockId", JsonNull.INSTANCE);
                bus.addProperty("targetLoaded", false);
                bus.addProperty("targetIsProxyController", false);
            }
        }
        return bus;
    }

    private static Set<String> parseNetworkIdFilter(JsonObject args) {
        Set<String> set = new HashSet<>();
        String single = Json.str(args, "networkId", null);
        if (single != null && !single.isBlank()) {
            set.add(single.trim());
        }
        JsonElement arrEl = args.get("networkIds");
        if (arrEl != null && !arrEl.isJsonNull()) {
            if (!arrEl.isJsonArray()) {
                throw new IllegalArgumentException("networkIds must be an array of strings");
            }
            for (JsonElement el : arrEl.getAsJsonArray()) {
                if (el.isJsonPrimitive() && el.getAsJsonPrimitive().isString()) {
                    String s = el.getAsString().trim();
                    if (!s.isEmpty()) set.add(s);
                }
            }
        }
        return set;
    }

    private static long safeAddLong(long a, long b) {
        try {
            return Math.addExact(a, b);
        } catch (ArithmeticException overflow) {
            return Long.MAX_VALUE;
        }
    }

    private static void collectAtPos(
            ServerLevel level,
            String dim,
            BlockPos pos,
            String sourceTag,
            IdentityHashMap<IGrid, DiscoveredGrid> discovered,
            List<IGrid> orderedGrids
    ) {
        IInWorldGridNodeHost host = GridHelper.getNodeHost(level, pos);
        if (host == null) return;

        collectNodeGrid(host.getGridNode(null), dim, pos, sourceTag, discovered, orderedGrids);
        for (Direction dir : Direction.values()) {
            collectNodeGrid(host.getGridNode(dir), dim, pos, sourceTag, discovered, orderedGrids);
        }
        if (host instanceof IPartHost partHost) {
            for (Direction dir : Direction.values()) {
                IPart part = partHost.getPart(dir);
                if (part != null) {
                    collectNodeGrid(part.getGridNode(), dim, pos, sourceTag, discovered, orderedGrids);
                }
            }
        }
    }

    private static void collectNodeGrid(
            IGridNode node,
            String dim,
            BlockPos pos,
            String sourceTag,
            IdentityHashMap<IGrid, DiscoveredGrid> discovered,
            List<IGrid> orderedGrids
    ) {
        if (node == null) return;
        IGrid grid = node.getGrid();
        if (grid == null) return;
        DiscoveredGrid existing = discovered.get(grid);
        if (existing == null) {
            Set<String> sources = new LinkedHashSet<>();
            sources.add(sourceTag);
            List<NodeLocation> locs = new ArrayList<>();
            locs.add(new NodeLocation(dim, pos.immutable()));
            existing = new DiscoveredGrid(grid, sources, locs);
            discovered.put(grid, existing);
            orderedGrids.add(grid);
        } else {
            existing.discoverySources().add(sourceTag);
        }
    }

    private static NodeLocation resolveNodeLocation(IGridNode node) {
        if (node == null) return null;
        Object owner = node.getOwner();
        BlockPos pos = null;
        String dim = node.getLevel() != null ? node.getLevel().dimension().location().toString() : null;
        if (owner instanceof BlockEntity be) {
            pos = be.getBlockPos();
            if (be.getLevel() != null) {
                dim = be.getLevel().dimension().location().toString();
            }
        } else if (owner instanceof AEBasePart basePart) {
            BlockEntity hostBe = basePart.getBlockEntity();
            if (hostBe != null) {
                pos = hostBe.getBlockPos();
                if (hostBe.getLevel() != null) {
                    dim = hostBe.getLevel().dimension().location().toString();
                }
            }
        } else if (owner instanceof IPartHost partHost && partHost.getLocation() != null) {
            pos = partHost.getLocation().getPos();
            if (partHost.getLocation().getLevel() != null) {
                dim = partHost.getLocation().getLevel().dimension().location().toString();
            }
        }
        if (pos == null || dim == null) return null;
        return new NodeLocation(dim, pos.immutable());
    }

    private static List<RegionGeometry> parseRegions(JsonElement regionsEl) {
        List<RegionGeometry> list = new ArrayList<>();
        if (regionsEl == null || regionsEl.isJsonNull()) return list;
        if (!regionsEl.isJsonArray()) {
            throw new IllegalArgumentException("regions must be an array");
        }
        for (JsonElement el : regionsEl.getAsJsonArray()) {
            if (!el.isJsonObject()) {
                throw new IllegalArgumentException("each region entry must be an object");
            }
            list.add(RegionGeometry.parse(el.getAsJsonObject()));
        }
        return list;
    }

    private static ServerLevel resolveDimension(MinecraftServer server, String dimension) {
        ResourceLocation rl = ResourceLocation.tryParse(dimension);
        if (rl == null) {
            throw new IllegalArgumentException("invalid dimension id: " + dimension);
        }
        ServerLevel level = server.getLevel(ResourceKey.create(Registries.DIMENSION, rl));
        if (level == null) {
            throw new IllegalArgumentException("unknown or unloaded dimension: " + dimension);
        }
        return level;
    }

    private static JsonObject posWithDim(String dimension, BlockPos pos) {
        JsonObject o = Json.obj();
        o.addProperty("dimension", dimension);
        o.addProperty("x", pos.getX());
        o.addProperty("y", pos.getY());
        o.addProperty("z", pos.getZ());
        return o;
    }

    private static double round2(double value) {
        return Math.round(value * 100.0) / 100.0;
    }

    private static Set<Object> CollectionsIdentitySet() {
        return java.util.Collections.newSetFromMap(new IdentityHashMap<>());
    }
}
