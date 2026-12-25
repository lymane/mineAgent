package dev.mineagent.bridge.storage.rs;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import dev.mineagent.bridge.Json;
import dev.mineagent.bridge.storage.StorageNetworkApi;
import net.minecraft.core.BlockPos;
import net.minecraft.server.level.ServerLevel;
import net.neoforged.fml.ModList;

/**
 * Refined Storage 2 (1.21.1) soft-dependency skeleton implementing {@link StorageNetworkApi}.
 * Excluded from compilation by {@code bridge-mod/build.ps1} when {@code refinedstorage-*.jar}
 * is absent (e.g. ATM10SKY); intended to bind RS2 {@code Network}, {@code StorageNetworkComponent},
 * and {@code AutocraftingNetworkComponent} when a 1.21.1 RS2 instance is attached.
 */
public final class Rs2StorageNetworkApi implements StorageNetworkApi {
    @Override
    public String networkKind() {
        return "rs2";
    }

    @Override
    public boolean available() {
        return ModList.get().isLoaded("refinedstorage");
    }

    @Override
    public JsonObject listNetworks(JsonObject args) {
        JsonObject out = Json.obj();
        out.addProperty("networkKind", "rs2");
        out.addProperty("discoveryMode", "nearby");
        out.add("networks", new JsonArray());
        out.addProperty("note", "RS2 adapter skeleton ready; awaiting 1.21.1 RS2 API jar binding.");
        return out;
    }

    @Override
    public JsonObject readNetworkInventory(JsonObject args) {
        throw new UnsupportedOperationException("RS2 inventory reader awaits 1.21.1 RS2 API jar binding.");
    }

    @Override
    public JsonObject readNetworkPatterns(JsonObject args) {
        throw new UnsupportedOperationException("RS2 pattern reader awaits 1.21.1 RS2 API jar binding.");
    }

    @Override
    public JsonObject readNetworkJobs(JsonObject args) {
        throw new UnsupportedOperationException("RS2 crafting job reader awaits 1.21.1 RS2 API jar binding.");
    }

    @Override
    public JsonObject inspectBlock(ServerLevel level, BlockPos pos) {
        return null;
    }
}
