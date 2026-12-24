package dev.mineagent.bridge.map.journeymap;

import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import dev.mineagent.bridge.GameBridge;
import dev.mineagent.bridge.Json;
import dev.mineagent.bridge.MineAgentBridge;
import dev.mineagent.bridge.map.MapOverlayApi;
import journeymap.api.v2.client.IClientAPI;
import journeymap.api.v2.client.display.PolygonOverlay;
import journeymap.api.v2.client.model.MapPolygon;
import journeymap.api.v2.client.model.ShapeProperties;
import journeymap.api.v2.client.model.TextProperties;
import journeymap.api.v2.common.waypoint.Waypoint;
import journeymap.api.v2.common.waypoint.WaypointFactory;
import net.minecraft.client.Minecraft;
import net.minecraft.core.BlockPos;
import net.minecraft.core.registries.Registries;
import net.minecraft.resources.ResourceKey;
import net.minecraft.resources.ResourceLocation;
import net.minecraft.world.level.Level;

import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Iterator;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;

/**
 * Physical-client implementation of {@link MapOverlayApi} backed by JourneyMap API v2.
 * Only ever creates, updates, and clears overlays and non-persistent waypoints tagged with
 * {@code modId = "mineagent"}.
 */
public final class JourneyMapBridgeImpl implements MapOverlayApi {
    private static final String OVERLAY_GROUP_NAME = "mineagent-regions";
    private static final Map<String, PolygonOverlay> OVERLAYS_BY_ID = new HashMap<>();
    private static final Map<String, Waypoint> WAYPOINTS_BY_ID = new HashMap<>();

    static void onMappingStopped() {
        synchronized (JourneyMapBridgeImpl.class) {
            OVERLAYS_BY_ID.clear();
            WAYPOINTS_BY_ID.clear();
        }
    }

    @Override
    public boolean ready() {
        return MineAgentJourneyMapPlugin.isReady();
    }

    @Override
    public JsonObject applyOverlay(JsonObject args) throws Exception {
        if (!GameBridge.running()) {
            throw new IllegalStateException("no singleplayer world loaded");
        }
        if (GameBridge.server().isPublished()) {
            throw new IllegalStateException("world is open to LAN; MineAgent map overlay is disabled outside private singleplayer");
        }

        String action = Json.str(args, "action", "").trim().toLowerCase(Locale.ROOT);
        if (!"show".equals(action) && !"clear".equals(action)) {
            throw new IllegalArgumentException("action must be 'show' or 'clear'");
        }

        IClientAPI jm = MineAgentJourneyMapPlugin.clientApi();
        if (jm == null) {
            throw new IllegalStateException("JourneyMap client API is not ready");
        }

        Minecraft client = Minecraft.getInstance();
        CompletableFuture<JsonObject> future = new CompletableFuture<>();
        Runnable task = () -> {
            try {
                if ("clear".equals(action)) {
                    future.complete(clearOnClientThread(jm));
                } else {
                    future.complete(showOnClientThread(jm, args));
                }
            } catch (Throwable t) {
                future.completeExceptionally(t);
            }
        };

        if (client.isSameThread()) {
            task.run();
        } else {
            client.execute(task);
        }
        return future.get(5, TimeUnit.SECONDS);
    }

    @Override
    public void clearAll() {
        IClientAPI jm = MineAgentJourneyMapPlugin.clientApi();
        if (jm == null) {
            onMappingStopped();
            return;
        }
        Minecraft client = Minecraft.getInstance();
        Runnable task = () -> {
            try {
                clearOnClientThread(jm);
            } catch (Throwable t) {
                MineAgentBridge.LOG.warn("[mineagent] failed to clear JourneyMap overlays: {}", t.toString());
            }
        };
        if (client.isSameThread()) {
            task.run();
        } else {
            client.execute(task);
        }
    }

    private static synchronized JsonObject clearOnClientThread(IClientAPI jm) {
        int prevCount = OVERLAYS_BY_ID.size() + WAYPOINTS_BY_ID.size();
        jm.removeAll(MineAgentBridge.MOD_ID);
        jm.removeAllWaypoints(MineAgentBridge.MOD_ID);
        OVERLAYS_BY_ID.clear();
        WAYPOINTS_BY_ID.clear();

        JsonObject out = Json.obj();
        out.addProperty("ok", true);
        out.addProperty("action", "clear");
        out.addProperty("shownRegions", 0);
        out.addProperty("shownWaypoints", 0);
        out.addProperty("clearedCount", prevCount);
        return out;
    }

    private static synchronized JsonObject showOnClientThread(IClientAPI jm, JsonObject args) throws Exception {
        Integer activeFloorY = null;
        if (args.has("activeFloorY") && !args.get("activeFloorY").isJsonNull()) {
            activeFloorY = args.get("activeFloorY").getAsInt();
        }

        Set<String> nextRegionIds = new HashSet<>();
        int shownRegions = 0;
        if (args.has("regions") && args.get("regions").isJsonArray()) {
            JsonArray regions = args.getAsJsonArray("regions");
            for (JsonElement el : regions) {
                if (!el.isJsonObject()) continue;
                JsonObject reg = el.getAsJsonObject();
                String regionId = Json.str(reg, "id", "").trim();
                if (regionId.isEmpty()) {
                    throw new IllegalArgumentException("each region must include non-empty id");
                }
                String name = Json.str(reg, "name", regionId).trim();
                if (name.isEmpty()) name = regionId;
                String dimStr = Json.str(reg, "dimension", "").trim();
                if (dimStr.isEmpty()) {
                    throw new IllegalArgumentException("region '" + regionId + "' must include dimension");
                }
                JsonObject geom = Json.sub(reg, "geometry");
                if (geom == null) {
                    throw new IllegalArgumentException("region '" + regionId + "' must include geometry");
                }

                int minY = Json.i(geom, "minY", 0);
                int maxY = Json.i(geom, "maxY", 0);
                if (activeFloorY != null && (activeFloorY < minY || activeFloorY > maxY)) {
                    continue;
                }

                List<BlockPos> polygonPoints = extractPolygonPoints(regionId, geom, minY);
                ResourceKey<Level> dimKey = parseDimensionKey(dimStr);
                int rgb = resolveColor(Json.str(reg, "color", null), Json.str(reg, "type", null));

                PolygonOverlay prev = OVERLAYS_BY_ID.remove(regionId);
                if (prev != null) {
                    jm.remove(prev);
                }

                ShapeProperties shapeProps = new ShapeProperties()
                        .setStrokeColor(rgb)
                        .setFillColor(rgb)
                        .setStrokeOpacity(0.90f)
                        .setFillOpacity(0.25f)
                        .setStrokeWidth(2.0f);
                TextProperties textProps = new TextProperties()
                        .setColor(0xFFFFFF)
                        .setBackgroundColor(0x000000)
                        .setBackgroundOpacity(0.55f)
                        .setFontShadow(true);

                PolygonOverlay overlay = new PolygonOverlay(
                        MineAgentBridge.MOD_ID,
                        dimKey,
                        shapeProps,
                        new MapPolygon(polygonPoints));
                overlay.setTitle(name);
                overlay.setLabel(name + " [Y " + minY + ".." + maxY + "]");
                overlay.setOverlayGroupName(OVERLAY_GROUP_NAME);
                overlay.setTextProperties(textProps);

                jm.show(overlay);
                OVERLAYS_BY_ID.put(regionId, overlay);
                nextRegionIds.add(regionId);
                shownRegions++;
            }
        }

        Iterator<Map.Entry<String, PolygonOverlay>> ovIt = OVERLAYS_BY_ID.entrySet().iterator();
        while (ovIt.hasNext()) {
            Map.Entry<String, PolygonOverlay> entry = ovIt.next();
            if (!nextRegionIds.contains(entry.getKey())) {
                jm.remove(entry.getValue());
                ovIt.remove();
            }
        }

        Set<String> nextWaypointIds = new HashSet<>();
        int shownWaypoints = 0;
        if (args.has("waypoints") && args.get("waypoints").isJsonArray()) {
            JsonArray waypoints = args.getAsJsonArray("waypoints");
            for (JsonElement el : waypoints) {
                if (!el.isJsonObject()) continue;
                JsonObject wpObj = el.getAsJsonObject();
                String wpId = Json.str(wpObj, "id", "").trim();
                if (wpId.isEmpty()) {
                    throw new IllegalArgumentException("each waypoint must include non-empty id");
                }
                String name = Json.str(wpObj, "name", wpId).trim();
                if (name.isEmpty()) name = wpId;
                String dimStr = Json.str(wpObj, "dimension", "").trim();
                if (dimStr.isEmpty()) {
                    throw new IllegalArgumentException("waypoint '" + wpId + "' must include dimension");
                }
                JsonObject posObj = Json.sub(wpObj, "position");
                if (posObj == null || !posObj.has("x") || !posObj.has("y") || !posObj.has("z")) {
                    throw new IllegalArgumentException("waypoint '" + wpId + "' must include position {x,y,z}");
                }
                BlockPos pos = new BlockPos(
                        Json.i(posObj, "x", 0),
                        Json.i(posObj, "y", 0),
                        Json.i(posObj, "z", 0));
                ResourceKey<Level> dimKey = parseDimensionKey(dimStr);
                int rgb = resolveColor(Json.str(wpObj, "color", null), "workspace");

                Waypoint prevWp = WAYPOINTS_BY_ID.remove(wpId);
                if (prevWp != null) {
                    jm.removeWaypoint(MineAgentBridge.MOD_ID, prevWp);
                }

                Waypoint wp = WaypointFactory.createClientWaypoint(
                        MineAgentBridge.MOD_ID,
                        pos,
                        name,
                        dimKey,
                        false);
                wp.setColor(rgb);
                wp.setPersistent(false);
                jm.addWaypoint(MineAgentBridge.MOD_ID, wp);
                WAYPOINTS_BY_ID.put(wpId, wp);
                nextWaypointIds.add(wpId);
                shownWaypoints++;
            }
        }

        Iterator<Map.Entry<String, Waypoint>> wpIt = WAYPOINTS_BY_ID.entrySet().iterator();
        while (wpIt.hasNext()) {
            Map.Entry<String, Waypoint> entry = wpIt.next();
            if (!nextWaypointIds.contains(entry.getKey())) {
                jm.removeWaypoint(MineAgentBridge.MOD_ID, entry.getValue());
                wpIt.remove();
            }
        }

        JsonObject out = Json.obj();
        out.addProperty("ok", true);
        out.addProperty("action", "show");
        out.addProperty("shownRegions", shownRegions);
        out.addProperty("shownWaypoints", shownWaypoints);
        if (activeFloorY != null) {
            out.addProperty("note", "Filtered overlays by activeFloorY=" + activeFloorY);
        }
        return out;
    }

    private static List<BlockPos> extractPolygonPoints(String regionId, JsonObject geom, int minY) {
        String kind = Json.str(geom, "kind", "").trim().toLowerCase(Locale.ROOT);
        if ("cuboid".equals(kind)) {
            int minX = Json.i(geom, "minX", 0);
            int maxX = Json.i(geom, "maxX", 0);
            int minZ = Json.i(geom, "minZ", 0);
            int maxZ = Json.i(geom, "maxZ", 0);
            return List.of(
                    new BlockPos(minX, minY, minZ),
                    new BlockPos(maxX, minY, minZ),
                    new BlockPos(maxX, minY, maxZ),
                    new BlockPos(minX, minY, maxZ));
        }
        if ("polygon".equals(kind)) {
            if (!geom.has("vertices") || !geom.get("vertices").isJsonArray()) {
                throw new IllegalArgumentException("polygon region '" + regionId + "' must include vertices array");
            }
            JsonArray arr = geom.getAsJsonArray("vertices");
            if (arr.size() < 3) {
                throw new IllegalArgumentException("polygon region '" + regionId + "' must have at least 3 vertices");
            }
            List<BlockPos> points = new ArrayList<>(arr.size());
            for (JsonElement el : arr) {
                if (!el.isJsonObject()) {
                    throw new IllegalArgumentException("polygon vertex must be an object {x, z}");
                }
                JsonObject vo = el.getAsJsonObject();
                points.add(new BlockPos(Json.i(vo, "x", 0), minY, Json.i(vo, "z", 0)));
            }
            return points;
        }
        throw new IllegalArgumentException("unsupported geometry kind for region '" + regionId + "': " + kind);
    }

    private static ResourceKey<Level> parseDimensionKey(String dimStr) {
        ResourceLocation rl = ResourceLocation.tryParse(dimStr);
        if (rl == null) {
            throw new IllegalArgumentException("invalid dimension id: " + dimStr);
        }
        return ResourceKey.create(Registries.DIMENSION, rl);
    }

    private static int resolveColor(String hexColor, String regionType) {
        if (hexColor != null && !hexColor.isBlank()) {
            String trimmed = hexColor.trim();
            if (trimmed.matches("^#[0-9a-fA-F]{6}$")) {
                return Integer.parseInt(trimmed.substring(1), 16);
            }
        }
        if (regionType == null) return 0xA855F7;
        return switch (regionType.trim().toLowerCase(Locale.ROOT)) {
            case "storage" -> 0x22C55E;
            case "production" -> 0xF59E0B;
            case "workspace" -> 0x38BDF8;
            default -> 0xA855F7;
        };
    }
}
