package dev.mineagent.bridge.pattern;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import java.util.List;
import net.minecraft.core.HolderLookup;
import net.minecraft.nbt.CompoundTag;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.world.item.ItemStack;

public record PatternPlan(List<Step> steps, JsonArray covered, JsonArray skipped) {
    public PatternPlan {
        steps = List.copyOf(steps);
    }

    public interface Backend {
        PatternPlan plan(ServerPlayer player, PatternOutputterEntity machine, JsonObject request);

        Check check(ServerPlayer player, String networkId, Step step);

        boolean samePattern(ItemStack first, ItemStack second, net.minecraft.world.level.Level level);
    }

    public enum Check { READY, ALREADY_AVAILABLE, NETWORK_UNAVAILABLE, RECIPE_CHANGED }

    public record Step(String recipeId, ItemStack pattern, JsonObject details) {
        CompoundTag save(HolderLookup.Provider registries) {
            CompoundTag tag = new CompoundTag();
            tag.putString("Recipe", recipeId);
            tag.put("Pattern", pattern.save(registries));
            tag.putString("Details", details.toString());
            return tag;
        }

        static Step load(CompoundTag tag, HolderLookup.Provider registries) {
            return new Step(tag.getString("Recipe"), ItemStack.parseOptional(registries, tag.getCompound("Pattern")),
                    com.google.gson.JsonParser.parseString(tag.getString("Details")).getAsJsonObject());
        }
    }
}
