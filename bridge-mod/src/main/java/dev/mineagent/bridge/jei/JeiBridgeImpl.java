package dev.mineagent.bridge.jei;

import com.google.gson.JsonObject;
import dev.mineagent.bridge.BridgeConfig;
import dev.mineagent.bridge.GameBridge;
import dev.mineagent.bridge.Json;
import mezz.jei.api.constants.VanillaTypes;
import mezz.jei.api.ingredients.ITypedIngredient;
import mezz.jei.api.recipe.IRecipeManager;
import mezz.jei.api.recipe.RecipeType;
import mezz.jei.api.recipe.category.IRecipeCategory;
import mezz.jei.api.runtime.IBookmarkManager;
import mezz.jei.api.runtime.IJeiRuntime;
import net.minecraft.client.Minecraft;
import net.minecraft.core.registries.BuiltInRegistries;
import net.minecraft.resources.ResourceLocation;
import net.minecraft.world.item.ItemStack;

import java.util.List;
import java.util.Locale;
import java.util.Optional;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;
import java.util.stream.Stream;

/**
 * Physical-client implementation of {@link JeiApi} backed by JEI's official
 * {@link IBookmarkManager} runtime API (live UI update + automatic JSON save).
 */
public final class JeiBridgeImpl implements JeiApi {
    @Override
    public boolean available() {
        return BridgeConfig.get().allowJeiBookmarks && MineAgentJeiPlugin.runtime() != null;
    }

    @Override
    public JsonObject bookmark(String rawAction, String rawItemId, String rawRecipeId, String rawRecipeType) throws Exception {
        if (!BridgeConfig.get().allowJeiBookmarks) {
            throw new IllegalStateException("JEI bookmark integration is disabled in config/mineagent.json (allowJeiBookmarks=false)");
        }
        if (!GameBridge.running()) {
            throw new IllegalStateException("no singleplayer world loaded");
        }
        if (GameBridge.server().isPublished()) {
            throw new IllegalStateException("world is open to LAN; MineAgent actions are disabled outside private singleplayer");
        }

        String action = rawAction == null ? "" : rawAction.trim().toLowerCase(Locale.ROOT);
        if (!"add".equals(action) && !"remove".equals(action)) {
            throw new IllegalArgumentException("action must be 'add' or 'remove'");
        }

        String itemId = normalizeOpt(rawItemId);
        String recipeId = normalizeOpt(rawRecipeId);
        String recipeType = normalizeOpt(rawRecipeType);
        if (itemId == null && recipeId == null) {
            throw new IllegalArgumentException("at least one of itemId or recipeId is required");
        }

        IJeiRuntime jei = MineAgentJeiPlugin.runtime();
        if (jei == null) {
            throw new IllegalStateException("JEI runtime is not currently available (wait for world load / reload to complete)");
        }

        Minecraft client = Minecraft.getInstance();
        CompletableFuture<JsonObject> future = new CompletableFuture<>();
        Runnable task = () -> {
            try {
                future.complete(applyOnClientThread(jei, action, itemId, recipeId, recipeType));
            } catch (NoSuchMethodError e) {
                future.completeExceptionally(new UnsupportedOperationException(
                        "installed JEI version does not expose IBookmarkManager"));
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

    private static JsonObject applyOnClientThread(
            IJeiRuntime jei,
            String action,
            String itemId,
            String recipeId,
            String recipeType
    ) {
        IBookmarkManager bookmarks = jei.getBookmarkManager();
        if (recipeId != null) {
            ResourceLocation targetRl = ResourceLocation.tryParse(recipeId);
            if (targetRl == null) {
                throw new IllegalArgumentException("invalid recipeId: " + recipeId);
            }
            JsonObject recipeRes = tryRecipeBookmark(jei.getRecipeManager(), bookmarks, action, targetRl, recipeType);
            if (recipeRes != null) {
                return recipeRes;
            }
            if (itemId == null) {
                throw new IllegalArgumentException("recipe not found in JEI runtime: " + recipeId);
            }
            JsonObject fallback = applyItemBookmark(jei, bookmarks, action, itemId);
            fallback.addProperty("fallbackToItem", true);
            fallback.addProperty("note",
                    "Recipe '" + recipeId + "' was not found in JEI runtime categories; applied bookmark to item '"
                            + fallback.get("resolvedId").getAsString() + "' instead.");
            return fallback;
        }
        return applyItemBookmark(jei, bookmarks, action, itemId);
    }

    private static JsonObject tryRecipeBookmark(
            IRecipeManager recipeManager,
            IBookmarkManager bookmarks,
            String action,
            ResourceLocation targetRl,
            String recipeTypeFilter
    ) {
        if (recipeTypeFilter != null) {
            ResourceLocation typeRl = ResourceLocation.tryParse(recipeTypeFilter);
            if (typeRl == null) {
                throw new IllegalArgumentException("invalid recipeType: " + recipeTypeFilter);
            }
            Optional<RecipeType<?>> typeOpt = recipeManager.getRecipeType(typeRl);
            if (typeOpt.isPresent()) {
                IRecipeCategory<?> category = recipeManager.getRecipeCategory(typeOpt.get());
                return matchInCategory(recipeManager, bookmarks, action, targetRl, category);
            }
            return null;
        }

        try (Stream<IRecipeCategory<?>> categories = recipeManager.createRecipeCategoryLookup().get()) {
            for (IRecipeCategory<?> category : (Iterable<IRecipeCategory<?>>) categories::iterator) {
                JsonObject hit = matchInCategory(recipeManager, bookmarks, action, targetRl, category);
                if (hit != null) {
                    return hit;
                }
            }
        }
        return null;
    }

    private static <R> JsonObject matchInCategory(
            IRecipeManager recipeManager,
            IBookmarkManager bookmarks,
            String action,
            ResourceLocation targetRl,
            IRecipeCategory<R> category
    ) {
        RecipeType<R> type = category.getRecipeType();
        try (Stream<R> recipes = recipeManager.createRecipeLookup(type).get()) {
            for (R recipe : (Iterable<R>) recipes::iterator) {
                ResourceLocation regName = category.getRegistryName(recipe);
                boolean matched = targetRl.equals(regName);
                if (!matched) {
                    List<ResourceLocation> sources = category.getSourceRecipeIds(recipe);
                    if (sources != null && sources.contains(targetRl)) {
                        matched = true;
                    }
                }
                if (!matched) continue;

                boolean alreadyPresent = bookmarks.contains(type, recipe);
                boolean applied;
                if ("add".equals(action)) {
                    applied = !alreadyPresent && bookmarks.add(type, recipe);
                } else {
                    applied = alreadyPresent && bookmarks.remove(type, recipe);
                }

                JsonObject out = Json.obj();
                out.addProperty("ok", true);
                out.addProperty("action", action);
                out.addProperty("applied", applied);
                out.addProperty("alreadyPresent", alreadyPresent);
                out.addProperty("targetKind", "recipe");
                out.addProperty("resolvedId", regName != null ? regName.toString() : targetRl.toString());
                out.addProperty("recipeType", type.getUid().toString());
                out.addProperty("fallbackToItem", false);
                return out;
            }
        }
        return null;
    }

    private static JsonObject applyItemBookmark(
            IJeiRuntime jei,
            IBookmarkManager bookmarks,
            String action,
            String rawItemId
    ) {
        String full = rawItemId.contains(":") ? rawItemId : "minecraft:" + rawItemId;
        ResourceLocation rl = ResourceLocation.tryParse(full);
        if (rl == null) {
            throw new IllegalArgumentException("invalid itemId: " + rawItemId);
        }
        if (!BuiltInRegistries.ITEM.containsKey(rl)) {
            throw new IllegalArgumentException("unknown item: " + full);
        }
        ItemStack stack = new ItemStack(BuiltInRegistries.ITEM.get(rl));
        Optional<ITypedIngredient<ItemStack>> typedOpt = jei.getIngredientManager()
                .createTypedIngredient(VanillaTypes.ITEM_STACK, stack, false);
        if (typedOpt.isEmpty()) {
            throw new IllegalArgumentException("JEI cannot represent item as a bookmarkable ingredient: " + full);
        }
        ITypedIngredient<ItemStack> typed = typedOpt.get();
        boolean alreadyPresent = bookmarks.contains(typed);
        boolean applied;
        if ("add".equals(action)) {
            applied = !alreadyPresent && bookmarks.add(typed);
        } else {
            applied = alreadyPresent && bookmarks.remove(typed);
        }

        JsonObject out = Json.obj();
        out.addProperty("ok", true);
        out.addProperty("action", action);
        out.addProperty("applied", applied);
        out.addProperty("alreadyPresent", alreadyPresent);
        out.addProperty("targetKind", "item");
        out.addProperty("resolvedId", rl.toString());
        out.addProperty("fallbackToItem", false);
        return out;
    }

    private static String normalizeOpt(String value) {
        if (value == null) return null;
        String trimmed = value.trim();
        return trimmed.isEmpty() ? null : trimmed;
    }
}
