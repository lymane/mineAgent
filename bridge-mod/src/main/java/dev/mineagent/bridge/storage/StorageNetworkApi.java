package dev.mineagent.bridge.storage;

import com.google.gson.JsonObject;
import net.minecraft.core.BlockPos;
import net.minecraft.server.level.ServerLevel;
import net.minecraft.world.item.crafting.Recipe;

/**
 * Platform-neutral read-only contract for optional storage network integrations
 * (e.g. Applied Energistics 2 and future Refined Storage 2).
 * Must never reference {@code appeng.*} or RS mod classes.
 */
public interface StorageNetworkApi {
    String networkKind();

    boolean available();

    JsonObject listNetworks(JsonObject args);

    JsonObject readNetworkInventory(JsonObject args);

    JsonObject readNetworkPatterns(JsonObject args);

    JsonObject readNetworkJobs(JsonObject args);

    JsonObject inspectBlock(ServerLevel level, BlockPos pos);

    default boolean isEquipmentIngredient(Recipe<?> recipe, int slot) {
        return false;
    }
}
