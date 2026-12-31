// Adapted from AgentInMinecraft v0.5.0-rc.3 (MIT License, Copyright (c) 2026 TomUWU)
package dev.mineagent.bridge;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import dev.mineagent.bridge.client.ClientApi;
import dev.mineagent.bridge.jei.JeiApi;
import dev.mineagent.bridge.map.MapFrontiersApi;
import dev.mineagent.bridge.map.MapOverlayApi;
import dev.mineagent.bridge.quests.QuestApi;
import dev.mineagent.bridge.storage.StorageNetworkApi;
import dev.mineagent.bridge.util.Dist2;
import net.minecraft.core.HolderLookup;
import net.minecraft.core.registries.BuiltInRegistries;
import net.minecraft.resources.ResourceLocation;
import net.minecraft.server.MinecraftServer;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.world.entity.player.Inventory;
import net.minecraft.world.item.Item;
import net.minecraft.world.item.ItemStack;
import net.minecraft.world.item.crafting.Ingredient;
import net.minecraft.world.item.crafting.RecipeHolder;
import net.neoforged.fml.ModList;

import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.TreeMap;

/** Registers the read-only query tools plus the optional client JEI bookmark tool. */
public final class ReadOnlyTools {
    private ReadOnlyTools() {}

    @FunctionalInterface
    private interface Handler {
        McpResult run(JsonObject args) throws Exception;
    }

    private static void reg(ToolRegistry registry, String name, String description, JsonObject schema, Handler handler) {
        registry.add(new McpTool() {
            @Override
            public String name() {
                return name;
            }

            @Override
            public String description() {
                return description;
            }

            @Override
            public JsonObject inputSchema() {
                return schema;
            }

            @Override
            public McpResult call(JsonObject args) throws Exception {
                return handler.run(args);
            }
        });
    }

    public static void registerAll(ToolRegistry registry) {
        registerStatus(registry);
        registerInventory(registry);
        registerRecipes(registry);
        registerKnowledge(registry);
        registerQuests(registry);
        registerEquipment(registry);
        registerInspectBlock(registry);
        registerScanNearby(registry);
        registerScanRegion(registry);
        registerHighlight(registry);
        registerJeiBookmark(registry);
        registerMapOverlay(registry);
        registerMapImportFrontiers(registry);
        registerNetworkList(registry);
        registerNetworkInventory(registry);
        registerNetworkPatterns(registry);
        registerNetworkJobs(registry);
    }

    private static void registerStatus(ToolRegistry registry) {
        reg(registry, "mc_status",
                "Live state of the game: running flag, tick, openToLan, dataRevision, world identity, "
                        + "online players, and client window/screen/lookingAt info when available.",
                ToolRegistry.schema(),
                args -> {
                    JsonObject snap = GameBridge.snapshot();
                    ClientApi client = ClientSupport.get();
                    if (client != null) {
                        try {
                            snap.add("client", client.clientInfo());
                        } catch (Throwable t) {
                            snap.addProperty("clientError", t.toString());
                        }
                    }
                    JsonObject bridge = Json.obj();
                    bridge.addProperty("id", MineAgentBridge.MOD_ID);
                    bridge.addProperty("name", "mineagent-bridge");
                    bridge.addProperty("mod", MineAgentBridge.VERSION);
                    bridge.addProperty("port", MineAgentBridge.port());
                    bridge.addProperty("dist", Dist2.string());
                    bridge.addProperty("allowCommands", BridgeConfig.get().allowCommands);
                    bridge.addProperty("allowWrite", false);
                    bridge.addProperty("allowJeiBookmarks", BridgeConfig.get().allowJeiBookmarks);
                    JsonObject map = Json.obj();
                    map.addProperty("journeymapInstalled", MapSupport.hasJourneyMap());
                    map.addProperty("journeymapReady", MapSupport.isJourneyMapReady());
                    map.addProperty("mapfrontiersInstalled", MapSupport.hasMapFrontiers());
                    map.addProperty("mapfrontiersReady", MapSupport.isMapFrontiersReady());
                    bridge.add("map", map);
                    JsonObject storage = Json.obj();
                    storage.addProperty("ae2Installed", StorageNetworkSupport.hasAe2());
                    storage.addProperty("ae2Ready", StorageNetworkSupport.isAe2Ready());
                    storage.addProperty("rs2Installed", StorageNetworkSupport.hasRs2());
                    storage.addProperty("rs2Ready", StorageNetworkSupport.isRs2Ready());
                    bridge.add("storage", storage);
                    bridge.add("multiblock", MultiblockSupport.statusJson());
                    snap.add("bridge", bridge);
                    return McpResult.text(Json.GSON.toJson(snap));
                });
    }

    private static void registerInventory(ToolRegistry registry) {
        JsonObject inv = ToolRegistry.schema();
        ToolRegistry.strProp(inv, "player", "Player name; defaults to the first online player.");
        reg(registry, "mc_inventory",
                "List a player's inventory (hotbar, main, armor, offhand) plus the selected hotbar slot.",
                inv,
                args -> GameBridge.onServer(() -> {
                    ServerPlayer player = GameBridge.player(Json.str(args, "player", null));
                    Inventory inventory = player.getInventory();
                    StringBuilder sb = new StringBuilder();
                    sb.append("player=").append(player.getGameProfile().getName())
                            .append(" selected=").append(inventory.selected).append('\n');
                    for (int i = 0; i < inventory.items.size(); i++) {
                        appendStack(sb, "slot" + i, inventory.items.get(i));
                    }
                    for (int i = 0; i < inventory.armor.size(); i++) {
                        appendStack(sb, "armor" + i, inventory.armor.get(i));
                    }
                    for (int i = 0; i < inventory.offhand.size(); i++) {
                        appendStack(sb, "offhand" + i, inventory.offhand.get(i));
                    }
                    return McpResult.text(sb.toString());
                }, 15000));
    }

    private static void registerRecipes(ToolRegistry registry) {
        JsonObject schema = ToolRegistry.schema("item");
        ToolRegistry.strProp(schema, "item", "Item id, e.g. kubejs:universal_press or minecraft:iron_ingot");
        ToolRegistry.intProp(schema, "limit", "Max recipes per section (default 20, cap 200).");
        ToolRegistry.boolProp(schema, "usage", "Also list recipes that consume this item (default true).");

        reg(registry, "mc_recipe",
                "Find recipes that produce or consume an item from the live server RecipeManager.",
                schema,
                args -> {
                    String id = Json.str(args, "item", "").trim();
                    if (id.isEmpty()) return McpResult.error("item is required");
                    int limit = Math.max(1, Math.min(200, Json.i(args, "limit", 20)));
                    boolean usage = Json.b(args, "usage", true);
                    return GameBridge.onServer(() -> {
                        MinecraftServer server = GameBridge.server();
                        Item item = resolveItem(id);
                        ItemStack probe = new ItemStack(item);
                        HolderLookup.Provider registries = server.registryAccess();

                        List<ProducerEntry> producers = new ArrayList<>();
                        List<String> consumers = new ArrayList<>();
                        Map<String, Integer> typeCounts = new TreeMap<>();
                        int uninspectable = 0;

                        for (RecipeHolder<?> holder : server.getRecipeManager().getRecipes()) {
                            String type = String.valueOf(BuiltInRegistries.RECIPE_TYPE.getKey(holder.value().getType()));
                            typeCounts.merge(type, 1, Integer::sum);
                            try {
                                ItemStack out = holder.value().getResultItem(registries);
                                if (!out.isEmpty() && out.getItem() == item) {
                                    String line = describeRecipe(holder, out);
                                    int priority = producerPriority(
                                            holder.id().toString(),
                                            type,
                                            holder.value().getIngredients().isEmpty(),
                                            line);
                                    producers.add(new ProducerEntry(priority, holder.id().toString(), line));
                                }
                                if (usage) {
                                    for (Ingredient ingredient : holder.value().getIngredients()) {
                                        if (ingredient.test(probe)) {
                                            consumers.add(holder.id() + "  [" + type + "]  -> "
                                                    + out.getCount() + "x " + itemId(out));
                                            break;
                                        }
                                    }
                                }
                            } catch (RuntimeException e) {
                                uninspectable++;
                            }
                        }

                        producers.sort(Comparator.comparingInt(ProducerEntry::priority)
                                .thenComparing(ProducerEntry::recipeId)
                                .thenComparing(ProducerEntry::line));
                        List<String> producerLines = new ArrayList<>(producers.size());
                        for (ProducerEntry entry : producers) {
                            producerLines.add(entry.line());
                        }
                        consumers.sort(String::compareTo);

                        StringBuilder sb = new StringBuilder();
                        sb.append("item: ").append(id).append('\n');
                        sb.append("== produced by (").append(producerLines.size()).append(") ==\n");
                        appendCapped(sb, producerLines, limit);
                        if (usage) {
                            sb.append("== used as ingredient by (").append(consumers.size()).append(") ==\n");
                            appendCapped(sb, consumers, limit);
                        }
                        if (uninspectable > 0) {
                            sb.append("note: ").append(uninspectable)
                                    .append(" recipes could not be inspected generically (custom recipe types)\n");
                        }
                        sb.append("== recipe types loaded (top 12) ==\n");
                        typeCounts.entrySet().stream()
                                .sorted((l, r) -> Integer.compare(r.getValue(), l.getValue()))
                                .limit(12)
                                .forEach(e -> sb.append("  ").append(e.getKey()).append(": ").append(e.getValue()).append('\n'));
                        return McpResult.text(sb.toString());
                    }, 45000);
                });
    }

    private static void registerKnowledge(ToolRegistry registry) {
        JsonObject schema = ToolRegistry.schema();
        ToolRegistry.strProp(schema, "filter", "Optional case-insensitive substring of mod id or name.");
        reg(registry, "mc_knowledge",
                "Discover the actual Minecraft version, installed mods/versions and enabled data packs.",
                schema,
                args -> GameBridge.onServer(() -> {
                    MinecraftServer server = GameBridge.server();
                    JsonObject out = Json.obj();
                    out.addProperty("minecraft", server.getServerVersion());
                    out.addProperty("bridgeVersion", MineAgentBridge.VERSION);
                    out.addProperty("allowCommands", BridgeConfig.get().allowCommands);
                    out.addProperty("allowWrite", false);
                    out.addProperty("allowJeiBookmarks", BridgeConfig.get().allowJeiBookmarks);
                    String filter = Json.str(args, "filter", "").toLowerCase(Locale.ROOT);
                    JsonArray mods = Json.arr();
                    for (var mod : ModList.get().getMods()) {
                        if (!(mod.getModId() + " " + mod.getDisplayName()).toLowerCase(Locale.ROOT).contains(filter)) continue;
                        JsonObject item = Json.obj();
                        item.addProperty("id", mod.getModId());
                        item.addProperty("name", mod.getDisplayName());
                        item.addProperty("version", mod.getVersion().toString());
                        mods.add(item);
                    }
                    out.add("mods", mods);
                    JsonArray packs = Json.arr();
                    for (String pack : server.getPackRepository().getSelectedIds()) packs.add(pack);
                    out.add("enabledDataPacks", packs);
                    JsonArray dims = Json.arr();
                    for (var level : server.getAllLevels()) {
                        JsonObject dim = Json.obj();
                        dim.addProperty("id", level.dimension().location().toString());
                        dim.addProperty("minY", level.getMinBuildHeight());
                        dim.addProperty("maxY", level.getMaxBuildHeight() - 1);
                        dims.add(dim);
                    }
                    out.add("dimensions", dims);
                    return McpResult.text(Json.GSON.toJson(out));
                }, 10000));
    }

    private static void registerQuests(ToolRegistry registry) {
        if (!QuestSupport.installed()) {
            MineAgentBridge.LOG.info("[mineagent] FTB Quests not detected; mc_quests not registered");
            return;
        }
        JsonObject summary = ToolRegistry.schema();
        ToolRegistry.strProp(summary, "player", "Player whose team progress to read; defaults to the first online player.");
        ToolRegistry.strProp(summary, "chapter", "Only chapters matching this title substring or exact chapter id.");
        ToolRegistry.intProp(summary, "limit", "Max quests to list (default 200, cap 500).");
        ToolRegistry.strProp(summary, "locale", "Quest lang file locale under config/ftbquests/quests/lang/<locale>.snbt (default zh_cn).");
        ToolRegistry.strProp(summary, "format", "Output format: 'text' (default) or 'json' (full structured graph without 500-quest truncation).");
        ToolRegistry.boolProp(summary, "privateOnly", "When format='json', return only quests in the current save's MineAgent private chapter.");

        reg(registry, "mc_quests",
                "Read the FTB Quests tree with completion state for the player's team.",
                summary,
                args -> GameBridge.onServer(() -> {
                    QuestApi api = QuestSupport.get();
                    if (api == null || !api.available()) {
                        return McpResult.error("quest file not loaded (no world yet, or FTB Quests unavailable)");
                    }
                    String format = Json.str(args, "format", "text");
                    if ("json".equalsIgnoreCase(format)) {
                        return McpResult.text(Json.GSON_WITH_NULLS.toJson(api.queryGraph(
                                Json.str(args, "player", null),
                                Json.str(args, "chapter", null),
                                Json.str(args, "locale", "zh_cn"),
                                Json.b(args, "privateOnly", false))));
                    }
                    return McpResult.text(api.summary(
                            Json.str(args, "player", null),
                            Json.str(args, "chapter", null),
                            Math.max(1, Math.min(500, Json.i(args, "limit", 200))),
                            Json.str(args, "locale", "zh_cn")));
                }, 20000));
    }

    private static void registerEquipment(ToolRegistry registry) {
        JsonObject schema = ToolRegistry.schema();
        ToolRegistry.strProp(schema, "player", "Player name; defaults to the first online player.");
        reg(registry, "mc_equipment",
                "Read structured player equipment slots (mainhand referencing selected hotbar slot, offhand, head, chest, legs, feet) with durability and enchantments.",
                schema,
                args -> GameBridge.onServer(() -> {
                    ServerPlayer player = GameBridge.player(Json.str(args, "player", null));
                    return McpResult.text(Json.GSON_WITH_NULLS.toJson(BlockInspector.readPlayerEquipment(player)));
                }, 10000));
    }

    private static void registerInspectBlock(ToolRegistry registry) {
        JsonObject schema = ToolRegistry.schema();
        ToolRegistry.intProp(schema, "x", "Optional target block X coordinate (must be provided with y and z).");
        ToolRegistry.intProp(schema, "y", "Optional target block Y coordinate (must be provided with x and z).");
        ToolRegistry.intProp(schema, "z", "Optional target block Z coordinate (must be provided with x and y).");
        ToolRegistry.strProp(schema, "dimension", "Optional target dimension id (e.g. minecraft:overworld).");
        ToolRegistry.strProp(schema, "player", "Optional player name used for dimension/distance context.");
        ToolRegistry.strProp(schema, "expectedBlockId", "Optional previously observed block id to detect removal or replacement.");
        reg(registry, "mc_inspect_block",
                "Inspect the crosshair target block or specified coordinates read-only, returning verification metadata, deduplicated item/fluid/energy capability snapshots, and vanilla machine details.",
                schema,
                args -> McpResult.text(Json.GSON_WITH_NULLS.toJson(BlockInspector.inspectBlock(args))));
    }

    private static void registerScanNearby(ToolRegistry registry) {
        JsonObject schema = ToolRegistry.schema();
        ToolRegistry.strProp(schema, "player", "Optional player name; defaults to the first online player.");
        ToolRegistry.intProp(schema, "radiusXZ", "Horizontal search radius in blocks (default 16, range 1..32).");
        ToolRegistry.intProp(schema, "radiusY", "Vertical search radius in blocks (default 8, range 1..16).");
        ToolRegistry.strProp(schema, "itemId", "Optional exact item registry ID filter.");
        ToolRegistry.strProp(schema, "componentsKey", "Optional component hash filter matching item variants.");
        ToolRegistry.strProp(schema, "cursor", "Optional scan continuation cursor from a previous truncated scan.");
        ToolRegistry.intProp(schema, "page", "Optional zero-based display page for storage sources (default 0).");
        ToolRegistry.intProp(schema, "limit", "Optional storage source page size (default 20, range 1..256).");
        reg(registry, "mc_scan_nearby",
                "Scan loaded nearby containers within inclusive bounds using time-sliced read-only snapshots, deduplicating double chests and separating machines and suspected proxy controllers.",
                schema,
                args -> McpResult.text(Json.GSON_WITH_NULLS.toJson(NearbyScanner.scanNearby(args))));
    }

    private static void registerScanRegion(ToolRegistry registry) {
        JsonObject schema = ToolRegistry.schema("regionsRevision", "regions");
        ToolRegistry.strProp(schema, "player", "Optional player name; defaults to the first online player.");
        ToolRegistry.strProp(schema, "mode", "Scan mode: 'devices' or 'inventory' (default 'devices').");
        ToolRegistry.intProp(schema, "regionsRevision", "Expected regions archive revision from Advisor.");
        ToolRegistry.arrProp(schema, "regions", "Non-empty array of resolved regions { id, name?, type?, dimension, geometry }.");
        ToolRegistry.objProp(schema, "deviceFilter",
                "Optional device filter object { blockId?, kind?, category? } where category is storage|machine|proxy_controller.");
        ToolRegistry.strProp(schema, "itemId", "Optional exact item registry ID filter.");
        ToolRegistry.strProp(schema, "componentsKey", "Optional component hash filter matching item variants.");
        ToolRegistry.strProp(schema, "cursor", "Optional scan continuation cursor from a previous truncated region scan.");
        ToolRegistry.intProp(schema, "page", "Optional zero-based display page (default 0).");
        ToolRegistry.intProp(schema, "limit", "Optional page size (default 20, range 1..256).");
        reg(registry, "mc_scan_region",
                "Scan block entities inside one or more 3D regions using time-sliced read-only snapshots, deduplicating multi-region overlaps and double chests, probing capabilities and neighbor connectivity.",
                schema,
                args -> McpResult.text(Json.GSON_WITH_NULLS.toJson(RegionScanner.scanRegion(args))));
    }

    private static void registerHighlight(ToolRegistry registry) {
        if (!ClientSupport.available()) {
            MineAgentBridge.LOG.info("[mineagent] client bridge unavailable; mc_highlight not registered");
            return;
        }
        JsonObject schema = ToolRegistry.schema("action");
        ToolRegistry.strProp(schema, "action", "Either 'highlight' or 'clear'.");
        ToolRegistry.strProp(schema, "dimension", "Target dimension ID (required for 'highlight').");
        ToolRegistry.arrProp(schema, "positions", "Array of {x, y, z} block coordinates (1..64, required for 'highlight').");
        ToolRegistry.intProp(schema, "durationSeconds", "Optional highlight duration in seconds (default 15, range 1..120).");
        ToolRegistry.strProp(schema, "label", "Optional human-readable label for the highlight.");
        ToolRegistry.strProp(schema, "color", "Optional #RRGGBB outline color (default #38BDF8).");
        ToolRegistry.strProp(schema, "expectedBlockId", "Optional expected block registry ID to reject stale or replaced targets.");
        ToolRegistry.boolProp(schema, "seeThrough", "Optional boolean to render wireframe through walls (default true).");
        reg(registry, "mc_highlight",
                "Display or clear a timed client-side wireframe outline around target block positions (UI only; never modifies world state).",
                schema,
                args -> {
                    ClientApi client = ClientSupport.get();
                    if (client == null) {
                        return McpResult.error("client highlight bridge is unavailable");
                    }
                    return McpResult.text(Json.GSON_WITH_NULLS.toJson(client.highlight(args)));
                });
    }

    private static void registerJeiBookmark(ToolRegistry registry) {
        if (!JeiSupport.installed()) {
            MineAgentBridge.LOG.info("[mineagent] JEI bookmark bridge not active; mc_jei_bookmark not registered");
            return;
        }
        JsonObject schema = ToolRegistry.schema("action");
        ToolRegistry.strProp(schema, "action", "Either 'add' or 'remove'.");
        ToolRegistry.strProp(schema, "itemId", "Optional item id (e.g. minecraft:iron_ingot). Also used as fallback if recipeId is not found.");
        ToolRegistry.strProp(schema, "recipeId", "Optional recipe registry id (e.g. allthemods:universal_press).");
        ToolRegistry.strProp(schema, "recipeType", "Optional JEI recipe type UID to narrow recipe lookup.");

        reg(registry, "mc_jei_bookmark",
                "Add or remove a live item or recipe bookmark in the local client JEI overlay (UI only; does not modify world state).",
                schema,
                args -> {
                    JeiApi api = JeiSupport.get();
                    if (api == null || !api.available()) {
                        return McpResult.error("JEI bookmark bridge is unavailable (disabled by config or JEI runtime not ready)");
                    }
                    JsonObject result = api.bookmark(
                            Json.str(args, "action", ""),
                            Json.str(args, "itemId", null),
                            Json.str(args, "recipeId", null),
                            Json.str(args, "recipeType", null));
                    return McpResult.text(Json.GSON.toJson(result));
                });
    }

    private static void registerMapOverlay(ToolRegistry registry) {
        if (!MapSupport.hasJourneyMap()) {
            MineAgentBridge.LOG.info("[mineagent] JourneyMap bridge not active; mc_map_overlay not registered");
            return;
        }
        JsonObject schema = ToolRegistry.schema("action");
        ToolRegistry.strProp(schema, "action", "Either 'show' or 'clear'.");
        ToolRegistry.intProp(schema, "activeFloorY", "Optional active floor Y coordinate to filter overlapping regions.");
        ToolRegistry.arrProp(schema, "regions", "Optional array of region objects { id, name, dimension, geometry, color?, type? }.");
        ToolRegistry.arrProp(schema, "waypoints", "Optional array of waypoint objects { id, name, dimension, position, color? }.");

        reg(registry, "mc_map_overlay",
                "Display or clear MineAgent region polygons and non-persistent waypoints on the JourneyMap client overlay (UI only; never modifies world or other mods' overlays).",
                schema,
                args -> {
                    MapOverlayApi api = MapSupport.journeyMapApi();
                    if (api == null || !api.ready()) {
                        return McpResult.error("JourneyMap overlay bridge is unavailable (JourneyMap runtime not ready)");
                    }
                    return McpResult.text(Json.GSON_WITH_NULLS.toJson(api.applyOverlay(args)));
                });
    }

    private static void registerMapImportFrontiers(ToolRegistry registry) {
        if (!MapSupport.hasMapFrontiers()) {
            MineAgentBridge.LOG.info("[mineagent] MapFrontiers bridge not active; mc_map_import_frontiers not registered");
            return;
        }
        JsonObject schema = ToolRegistry.schema();
        ToolRegistry.strProp(schema, "dimension", "Optional dimension ID filter (e.g. minecraft:overworld).");

        reg(registry, "mc_map_import_frontiers",
                "Read MapFrontiers global and personal frontiers read-only (never mutates MapFrontiers data).",
                schema,
                args -> {
                    MapFrontiersApi api = MapSupport.mapFrontiersApi();
                    if (api == null || !api.ready()) {
                        return McpResult.error("MapFrontiers bridge is unavailable (MapFrontiers client API not ready)");
                    }
                    return McpResult.text(Json.GSON_WITH_NULLS.toJson(
                            api.listFrontiers(Json.str(args, "dimension", null))));
                });
    }

    private static void registerNetworkList(ToolRegistry registry) {
        if (!StorageNetworkSupport.installed()) {
            MineAgentBridge.LOG.info("[mineagent] no supported storage network mod active; mc_network_list not registered");
            return;
        }
        JsonObject schema = ToolRegistry.schema();
        ToolRegistry.strProp(schema, "player", "Optional player name used for nearby discovery origin and default dimension.");
        ToolRegistry.intProp(schema, "radiusXZ", "Optional nearby discovery radius in blocks (default 64, range 1..128).");
        ToolRegistry.intProp(schema, "x", "Optional anchor block X coordinate (must be provided with y and z).");
        ToolRegistry.intProp(schema, "y", "Optional anchor block Y coordinate (must be provided with x and z).");
        ToolRegistry.intProp(schema, "z", "Optional anchor block Z coordinate (must be provided with x and y).");
        ToolRegistry.strProp(schema, "dimension", "Optional target dimension id for anchor discovery.");
        ToolRegistry.arrProp(schema, "regions", "Optional array of resolved regions { id, name?, type?, dimension, geometry } to scan loaded chunks for storage networks.");

        reg(registry, "mc_network_list",
                "Discover loaded AE2/RS2 storage networks read-only (never force-loads chunks) and return health, energy, channel, and storage bus summaries.",
                schema,
                args -> {
                    StorageNetworkApi api = StorageNetworkSupport.ae2Api();
                    if (api == null || !api.available()) {
                        api = StorageNetworkSupport.rs2Api();
                    }
                    if (api == null || !api.available()) {
                        return McpResult.error("storage network bridge is unavailable");
                    }
                    return McpResult.text(Json.GSON_WITH_NULLS.toJson(api.listNetworks(args)));
                });
    }

    private static void registerNetworkInventory(ToolRegistry registry) {
        if (!StorageNetworkSupport.installed()) {
            MineAgentBridge.LOG.info("[mineagent] no supported storage network mod active; mc_network_inventory not registered");
            return;
        }
        JsonObject schema = ToolRegistry.schema();
        ToolRegistry.strProp(schema, "player", "Optional player name used for nearby discovery origin and default dimension.");
        ToolRegistry.arrProp(schema, "networkIds", "Optional array of networkId strings to read; omits to read all discovered networks.");
        ToolRegistry.strProp(schema, "networkId", "Optional single networkId string to read.");
        ToolRegistry.intProp(schema, "radiusXZ", "Optional nearby discovery radius in blocks (default 64, range 1..128).");
        ToolRegistry.intProp(schema, "x", "Optional anchor block X coordinate (must be provided with y and z).");
        ToolRegistry.intProp(schema, "y", "Optional anchor block Y coordinate (must be provided with x and z).");
        ToolRegistry.intProp(schema, "z", "Optional anchor block Z coordinate (must be provided with x and y).");
        ToolRegistry.strProp(schema, "dimension", "Optional target dimension id for anchor discovery.");
        ToolRegistry.arrProp(schema, "regions", "Optional array of resolved regions to locate storage networks.");
        ToolRegistry.strProp(schema, "itemId", "Optional exact item registry ID filter.");
        ToolRegistry.strProp(schema, "componentsKey", "Optional component hash filter matching item variants.");
        ToolRegistry.strProp(schema, "query", "Optional case-insensitive item/fluid ID or display name substring filter.");
        ToolRegistry.intProp(schema, "page", "Optional zero-based page index (default 0).");
        ToolRegistry.intProp(schema, "limit", "Optional items per page (default 50, range 1..200).");

        reg(registry, "mc_network_inventory",
                "Read cached AE2/RS2 storage network inventory read-only with 64-bit counts, fluid stacks, extended key summaries, and storage bus targets.",
                schema,
                args -> {
                    StorageNetworkApi api = StorageNetworkSupport.ae2Api();
                    if (api == null || !api.available()) {
                        api = StorageNetworkSupport.rs2Api();
                    }
                    if (api == null || !api.available()) {
                        return McpResult.error("storage network bridge is unavailable");
                    }
                    return McpResult.text(Json.GSON_WITH_NULLS.toJson(api.readNetworkInventory(args)));
                });
    }

    private static void registerNetworkPatterns(ToolRegistry registry) {
        if (!StorageNetworkSupport.installed()) {
            MineAgentBridge.LOG.info("[mineagent] no supported storage network mod active; mc_network_patterns not registered");
            return;
        }
        JsonObject schema = ToolRegistry.schema();
        ToolRegistry.strProp(schema, "player", "Optional player name used for discovery origin.");
        ToolRegistry.arrProp(schema, "networkIds", "Optional array of networkId strings to read.");
        ToolRegistry.strProp(schema, "networkId", "Optional single networkId string to read.");
        ToolRegistry.intProp(schema, "radiusXZ", "Optional nearby discovery radius in blocks (default 64, range 1..128).");
        ToolRegistry.intProp(schema, "x", "Optional anchor or provider X coordinate.");
        ToolRegistry.intProp(schema, "y", "Optional anchor or provider Y coordinate.");
        ToolRegistry.intProp(schema, "z", "Optional anchor or provider Z coordinate.");
        ToolRegistry.strProp(schema, "dimension", "Optional target dimension id.");
        ToolRegistry.arrProp(schema, "regions", "Optional array of resolved regions.");
        ToolRegistry.strProp(schema, "outputItemId", "Optional filter by pattern output item/fluid ID.");
        ToolRegistry.strProp(schema, "inputItemId", "Optional filter by pattern input item/fluid ID.");
        ToolRegistry.strProp(schema, "patternKind", "Optional filter: crafting | processing | smithing | stonecutting | other.");
        ToolRegistry.intProp(schema, "page", "Optional zero-based page index (default 0).");
        ToolRegistry.intProp(schema, "limit", "Optional patterns per page (default 50, range 1..200).");

        reg(registry, "mc_network_patterns",
                "Read encoded AE2/RS2 crafting and processing patterns with pattern provider positions and target machine summaries read-only.",
                schema,
                args -> {
                    StorageNetworkApi api = StorageNetworkSupport.ae2Api();
                    if (api == null || !api.available()) {
                        api = StorageNetworkSupport.rs2Api();
                    }
                    if (api == null || !api.available()) {
                        return McpResult.error("storage network bridge is unavailable");
                    }
                    return McpResult.text(Json.GSON_WITH_NULLS.toJson(api.readNetworkPatterns(args)));
                });
    }

    private static void registerNetworkJobs(ToolRegistry registry) {
        if (!StorageNetworkSupport.installed()) {
            MineAgentBridge.LOG.info("[mineagent] no supported storage network mod active; mc_network_jobs not registered");
            return;
        }
        JsonObject schema = ToolRegistry.schema();
        ToolRegistry.strProp(schema, "player", "Optional player name used for discovery origin.");
        ToolRegistry.arrProp(schema, "networkIds", "Optional array of networkId strings to read.");
        ToolRegistry.strProp(schema, "networkId", "Optional single networkId string to read.");
        ToolRegistry.intProp(schema, "radiusXZ", "Optional nearby discovery radius in blocks (default 64, range 1..128).");
        ToolRegistry.intProp(schema, "x", "Optional anchor X coordinate.");
        ToolRegistry.intProp(schema, "y", "Optional anchor Y coordinate.");
        ToolRegistry.intProp(schema, "z", "Optional anchor Z coordinate.");
        ToolRegistry.strProp(schema, "dimension", "Optional target dimension id.");
        ToolRegistry.arrProp(schema, "regions", "Optional array of resolved regions.");

        reg(registry, "mc_network_jobs",
                "Read AE2/RS2 crafting CPUs, active job progress, waitingFor items, cantStoreItems/suspended stall diagnostics, and suspect pattern provider positions read-only.",
                schema,
                args -> {
                    StorageNetworkApi api = StorageNetworkSupport.ae2Api();
                    if (api == null || !api.available()) {
                        api = StorageNetworkSupport.rs2Api();
                    }
                    if (api == null || !api.available()) {
                        return McpResult.error("storage network bridge is unavailable");
                    }
                    return McpResult.text(Json.GSON_WITH_NULLS.toJson(api.readNetworkJobs(args)));
                });
    }

    private static void appendStack(StringBuilder sb, String slot, ItemStack stack) {
        if (stack == null || stack.isEmpty()) return;
        String id = String.valueOf(BuiltInRegistries.ITEM.getKey(stack.getItem()));
        sb.append(slot).append(": ").append(id).append(" x").append(stack.getCount());
        String name = stack.getHoverName().getString();
        if (!name.isEmpty() && !name.equals(id)) sb.append(" (\"").append(name).append("\")");
        if (stack.isDamageableItem()) sb.append(" dmg=").append(stack.getDamageValue());
        sb.append('\n');
    }

    private static void appendCapped(StringBuilder sb, List<String> lines, int limit) {
        if (lines.isEmpty()) {
            sb.append("  (none)\n");
            return;
        }
        for (int i = 0; i < Math.min(lines.size(), limit); i++) {
            sb.append("  ").append(lines.get(i)).append('\n');
        }
        if (lines.size() > limit) {
            sb.append("  … ").append(lines.size() - limit).append(" more\n");
        }
    }

    private record ProducerEntry(int priority, String recipeId, String line) {}

    private static int producerPriority(String recipeId, String recipeType, boolean noIngredients, String line) {
        int arrowIdx = line.indexOf("  <- ");
        if (noIngredients || arrowIdx < 0) return 90;

        String id = recipeId.toLowerCase(Locale.ROOT);
        String type = recipeType.toLowerCase(Locale.ROOT);
        String ingredientsLower = line.substring(arrowIdx + 5).toLowerCase(Locale.ROOT);

        if (id.startsWith("occultism:miner")
                || id.contains("miner_foliot")
                || id.contains("miner_djinni")
                || id.contains("miner_afrit")
                || id.contains("miner_marid")
                || (id.startsWith("exdeorum:") && id.contains("sieve"))
                || type.contains("sieve")
                || id.startsWith("productivebees:")
                || id.startsWith("mysticalagriculture:")
                || id.startsWith("industrialforegoing:laser_drill")
                || id.startsWith("botanypots:")) {
            return 60;
        }
        if (id.contains("decompress")
                || id.contains("uncompress")
                || id.contains("uncraft")
                || id.contains("recycling")
                || id.contains("transmutation")
                || id.contains("_from_compressed")
                || id.startsWith("allthecompressed:")
                || id.startsWith("exdeorum:compressed_")
                || ingredientsLower.contains("allthecompressed:")
                || ingredientsLower.contains("exdeorum:compressed_")) {
            return 50;
        }
        if ((id.contains("deepslate_") && id.contains("_ore"))
                || (ingredientsLower.contains("deepslate_") && ingredientsLower.contains("_ore"))
                || id.contains("_from_nuggets")
                || (id.startsWith("minecraft:") && id.contains("_from_") && id.endsWith("_block"))) {
            return 40;
        }
        if (id.startsWith("allthemods:") || id.startsWith("kubejs:") || id.startsWith("atm:")) {
            return 5;
        }
        if (id.startsWith("minecraft:") && !id.contains("_from_")) {
            return 10;
        }
        if (id.startsWith("minecraft:") && (id.contains("_from_raw_") || ingredientsLower.contains("raw_"))) {
            return 15;
        }
        if (id.startsWith("minecraft:")) {
            return 20;
        }
        if ("minecraft:crafting".equals(type)
                || "minecraft:smelting".equals(type)
                || "minecraft:blasting".equals(type)
                || "minecraft:stonecutting".equals(type)) {
            return 25;
        }
        return 30;
    }

    private static String describeRecipe(RecipeHolder<?> holder, ItemStack out) {
        StringBuilder sb = new StringBuilder();
        var recipe = holder.value();
        sb.append(holder.id()).append(" [").append(BuiltInRegistries.RECIPE_TYPE.getKey(recipe.getType()))
                .append("]  -> ").append(out.getCount()).append("x ").append(recipeItemKey(out));
        List<String> parts = new ArrayList<>();
        StorageNetworkApi ae2 = StorageNetworkSupport.ae2Api();
        List<Ingredient> ingredients = recipe.getIngredients();
        for (int slot = 0; slot < ingredients.size(); slot++) {
            Ingredient ingredient = ingredients.get(slot);
            boolean catalyst = ae2 != null && !ingredient.isEmpty() && ae2.isEquipmentIngredient(recipe, slot);
            parts.add((catalyst ? "catalyst " : "") + describeIngredient(ingredient));
        }
        if (!parts.isEmpty()) sb.append("  <- ").append(String.join(" + ", parts));
        return sb.toString();
    }

    private static String describeIngredient(Ingredient ingredient) {
        ItemStack[] items = ingredient.getItems();
        if (items.length == 0) return "(empty)";
        ItemStack first = items[0];
        String name = first.getCount() + "x " + recipeItemKey(first);
        return items.length == 1 ? name : name + " (1 of " + items.length + ")";
    }

    private static String itemId(ItemStack stack) {
        return String.valueOf(BuiltInRegistries.ITEM.getKey(stack.getItem()));
    }

    private static String recipeItemKey(ItemStack stack) {
        String components = BlockInspector.componentsKey(stack);
        return components == null ? itemId(stack) : itemId(stack) + "#" + components;
    }

    private static Item resolveItem(String id) {
        String full = id.contains(":") ? id : "minecraft:" + id;
        ResourceLocation rl = ResourceLocation.tryParse(full);
        if (rl == null) throw new IllegalArgumentException("not a valid item id: " + id);
        if (!BuiltInRegistries.ITEM.containsKey(rl)) throw new IllegalArgumentException("unknown item: " + id);
        return BuiltInRegistries.ITEM.get(rl);
    }
}
