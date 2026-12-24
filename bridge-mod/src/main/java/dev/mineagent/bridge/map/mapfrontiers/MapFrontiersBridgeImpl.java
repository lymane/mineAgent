package dev.mineagent.bridge.map.mapfrontiers;

import com.google.gson.JsonArray;
import com.google.gson.JsonNull;
import com.google.gson.JsonObject;
import dev.mineagent.bridge.GameBridge;
import dev.mineagent.bridge.Json;
import dev.mineagent.bridge.MineAgentBridge;
import dev.mineagent.bridge.map.MapFrontiersApi;
import games.alejandrocoria.mapfrontiers.api.MapFrontiersAPI;
import games.alejandrocoria.mapfrontiers.api.client.ClientFrontierService;
import games.alejandrocoria.mapfrontiers.api.client.IMapFrontiersClientAPI;
import games.alejandrocoria.mapfrontiers.api.model.DimensionId;
import games.alejandrocoria.mapfrontiers.api.model.FrontierDataView;
import games.alejandrocoria.mapfrontiers.api.model.FrontierShape;
import games.alejandrocoria.mapfrontiers.api.model.FrontierShapeType;
import games.alejandrocoria.mapfrontiers.api.model.Point2i;
import games.alejandrocoria.mapfrontiers.api.plugin.IMapFrontiersClientPlugin;
import net.minecraft.client.Minecraft;
import net.minecraft.server.level.ServerLevel;

import java.util.ArrayList;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;

/**
 * Physical-client read-only adapter for MapFrontiers.
 * Registers via {@link MapFrontiersAPI#registerClientPlugin(IMapFrontiersClientPlugin)}
 * and only calls read-only frontier list methods; never creates, updates, or deletes frontiers.
 */
public final class MapFrontiersBridgeImpl implements MapFrontiersApi, IMapFrontiersClientPlugin {
    private volatile IMapFrontiersClientAPI clientApi;

    public MapFrontiersBridgeImpl() {
        MapFrontiersAPI.registerClientPlugin(this);
    }

    @Override
    public String getModId() {
        return MineAgentBridge.MOD_ID;
    }

    @Override
    public void initialize(IMapFrontiersClientAPI api) {
        this.clientApi = api;
        MineAgentBridge.LOG.info("[mineagent] MapFrontiers client plugin initialized");
    }

    @Override
    public void shutdown(IMapFrontiersClientAPI api) {
        this.clientApi = null;
    }

    @Override
    public boolean ready() {
        return this.clientApi != null;
    }

    @Override
    public JsonObject listFrontiers(String dimensionFilter) throws Exception {
        if (!GameBridge.running()) {
            throw new IllegalStateException("no singleplayer world loaded");
        }
        if (GameBridge.server().isPublished()) {
            throw new IllegalStateException("world is open to LAN; MineAgent map import is disabled outside private singleplayer");
        }

        IMapFrontiersClientAPI api = this.clientApi;
        if (api == null) {
            throw new IllegalStateException("MapFrontiers client API is not ready");
        }

        String normalizedFilter = dimensionFilter == null || dimensionFilter.isBlank()
                ? null
                : dimensionFilter.trim();
        List<String> targetDims = resolveDimensions(normalizedFilter);

        Minecraft client = Minecraft.getInstance();
        CompletableFuture<JsonObject> future = new CompletableFuture<>();
        Runnable task = () -> {
            try {
                future.complete(readFrontiersOnClientThread(api, normalizedFilter, targetDims));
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

    private static List<String> resolveDimensions(String normalizedFilter) {
        if (normalizedFilter != null) {
            return List.of(normalizedFilter);
        }
        return GameBridge.onServer(() -> {
            Set<String> dims = new LinkedHashSet<>();
            for (ServerLevel level : GameBridge.server().getAllLevels()) {
                dims.add(level.dimension().location().toString());
            }
            if (dims.isEmpty()) {
                dims.add("minecraft:overworld");
            }
            return new ArrayList<>(dims);
        }, 5000);
    }

    private static JsonObject readFrontiersOnClientThread(
            IMapFrontiersClientAPI api,
            String normalizedFilter,
            List<String> targetDims
    ) {
        ClientFrontierService service = api.frontiers();
        Set<String> seenIds = new LinkedHashSet<>();
        JsonArray frontiersArr = Json.arr();

        for (String dim : targetDims) {
            DimensionId dimId = new DimensionId(dim);
            appendFrontiers(service.listGlobalFrontiers(dimId), seenIds, frontiersArr);
            appendFrontiers(service.listPersonalFrontiers(dimId), seenIds, frontiersArr);
        }

        JsonObject out = Json.obj();
        out.addProperty("ok", true);
        if (normalizedFilter != null) {
            out.addProperty("dimensionFilter", normalizedFilter);
        } else {
            out.add("dimensionFilter", JsonNull.INSTANCE);
        }
        out.add("frontiers", frontiersArr);
        return out;
    }

    private static void appendFrontiers(
            List<FrontierDataView> list,
            Set<String> seenIds,
            JsonArray outArr
    ) {
        if (list == null) return;
        for (FrontierDataView view : list) {
            if (view == null || view.id() == null || view.id().value() == null) continue;
            String uuid = view.id().value().toString();
            if (!seenIds.add(uuid)) continue;

            JsonObject entry = Json.obj();
            entry.addProperty("sourceFrontierId", uuid);
            entry.addProperty("name", formatFrontierName(view.name1(), view.name2(), uuid));
            entry.addProperty("dimension", view.dimension() != null ? view.dimension().value() : "minecraft:overworld");
            entry.addProperty("color", String.format(Locale.ROOT, "#%06X", view.color() & 0xFFFFFF));
            entry.addProperty("frontierType", view.type() != null ? view.type().name() : "PERSONAL");

            FrontierShape shape = view.shape();
            FrontierShapeType shapeType = shape != null ? shape.type() : null;
            String shapeName = shapeType != null ? shapeType.name() : "UNKNOWN";
            entry.addProperty("shapeType", shapeName);

            if (shapeType == FrontierShapeType.VERTEX) {
                JsonArray verticesArr = Json.arr();
                List<Point2i> vertices = shape.vertices();
                if (vertices != null) {
                    for (Point2i p : vertices) {
                        JsonObject vo = Json.obj();
                        vo.addProperty("x", p.x());
                        vo.addProperty("z", p.z());
                        verticesArr.add(vo);
                    }
                }
                entry.add("vertices", verticesArr);
                boolean importable = verticesArr.size() >= 3;
                entry.addProperty("importable", importable);
                if (!importable) {
                    entry.addProperty("reason", "vertex_frontier_has_fewer_than_3_vertices");
                }
            } else if (shapeType == FrontierShapeType.CHUNK) {
                int chunkCount = shape.chunks() != null ? shape.chunks().size() : 0;
                entry.addProperty("chunkCount", chunkCount);
                entry.addProperty("importable", false);
                entry.addProperty("reason", "chunk_frontier_not_vertex_polygon");
            } else {
                entry.addProperty("importable", false);
                entry.addProperty("reason", "unsupported_frontier_shape_" + shapeName.toLowerCase(Locale.ROOT));
            }
            outArr.add(entry);
        }
    }

    private static String formatFrontierName(String name1, String name2, String uuid) {
        String n1 = name1 == null ? "" : name1.trim();
        String n2 = name2 == null ? "" : name2.trim();
        if (!n1.isEmpty() && !n2.isEmpty()) return n1 + " " + n2;
        if (!n1.isEmpty()) return n1;
        if (!n2.isEmpty()) return n2;
        return "Frontier " + uuid.substring(0, Math.min(8, uuid.length()));
    }
}
