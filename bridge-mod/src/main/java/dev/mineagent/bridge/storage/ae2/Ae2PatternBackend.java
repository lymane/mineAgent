package dev.mineagent.bridge.storage.ae2;

import appeng.api.crafting.IPatternDetails;
import appeng.api.crafting.PatternDetailsHelper;
import appeng.api.networking.GridHelper;
import appeng.api.networking.IGrid;
import appeng.api.networking.IGridNode;
import appeng.api.networking.IInWorldGridNodeHost;
import appeng.api.networking.crafting.ICraftingProvider;
import appeng.api.networking.crafting.ICraftingService;
import appeng.api.parts.IPart;
import appeng.api.parts.IPartHost;
import appeng.api.stacks.AEItemKey;
import appeng.api.stacks.GenericStack;
import appeng.crafting.pattern.AECraftingPattern;
import appeng.crafting.pattern.AEProcessingPattern;
import appeng.helpers.patternprovider.PatternProviderLogicHost;
import appeng.recipes.handlers.InscriberProcessType;
import appeng.recipes.handlers.InscriberRecipe;
import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import dev.mineagent.bridge.Json;
import dev.mineagent.bridge.BlockInspector;
import dev.mineagent.bridge.pattern.PatternOutputterEntity;
import dev.mineagent.bridge.pattern.PatternPlan;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.IdentityHashMap;
import java.util.List;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import net.minecraft.core.BlockPos;
import net.minecraft.core.Direction;
import net.minecraft.core.HolderLookup;
import net.minecraft.core.NonNullList;
import net.minecraft.core.registries.BuiltInRegistries;
import net.minecraft.core.registries.Registries;
import net.minecraft.resources.ResourceKey;
import net.minecraft.resources.ResourceLocation;
import net.minecraft.server.MinecraftServer;
import net.minecraft.server.level.ServerLevel;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.world.item.ItemStack;
import net.minecraft.world.item.crafting.AbstractCookingRecipe;
import net.minecraft.world.item.crafting.BlastingRecipe;
import net.minecraft.world.item.crafting.CraftingRecipe;
import net.minecraft.world.item.crafting.CraftingInput;
import net.minecraft.world.item.crafting.SingleRecipeInput;
import net.minecraft.world.item.crafting.Ingredient;
import net.minecraft.world.item.crafting.Recipe;
import net.minecraft.world.item.crafting.RecipeHolder;
import net.minecraft.world.item.crafting.ShapedRecipe;
import net.minecraft.world.item.crafting.ShapelessRecipe;
import net.minecraft.world.item.crafting.SmeltingRecipe;
import net.minecraft.world.item.crafting.SmithingRecipe;
import net.minecraft.world.item.crafting.StonecutterRecipe;
import net.minecraft.world.level.Level;
import net.minecraft.world.level.chunk.LevelChunk;

final class Ae2PatternBackend implements PatternPlan.Backend {
    static final Ae2PatternBackend INSTANCE = new Ae2PatternBackend();

    private Ae2PatternBackend() {}

    @Override
    public PatternPlan plan(ServerPlayer player, PatternOutputterEntity machine, JsonObject request) {
        MinecraftServer server = player.serverLevel().getServer();
        ServerLevel level = player.serverLevel();
        HolderLookup.Provider registries = server.registryAccess();
        String networkId = Json.str(request, "networkId", "").trim();
        IGrid grid = findGridByNetworkId(server, networkId);
        if (grid == null) {
            throw new IllegalStateException("ME network not found or unloaded: " + networkId);
        }
        if (!networkAvailable(grid)) throw new IllegalStateException("ME network is offline or partly unloaded");

        JsonArray candidates = request.has("candidates") && request.get("candidates").isJsonArray()
                ? request.getAsJsonArray("candidates")
                : new JsonArray();
        boolean includePreviouslyEmitted = Json.b(request, "includePreviouslyEmitted", false);
        Set<String> selectedIds = parseStringSet(request.get("selectedRecipeIds"));

        List<ItemStack> existingPatterns = collectExistingPatternStacks(grid, level);
        ICraftingService crafting = grid.getCraftingService();
        List<PatternPlan.Step> steps = new ArrayList<>();
        JsonArray covered = new JsonArray();
        JsonArray skipped = new JsonArray();

        for (JsonElement element : candidates) {
            if (!element.isJsonObject()) continue;
            JsonObject candidate = element.getAsJsonObject();
            String recipeIdStr = Json.str(candidate, "recipeId", "").trim();
            if (recipeIdStr.isEmpty()) {
                skipped.add(skipEntry("", "missing recipeId"));
                continue;
            }
            if (!selectedIds.isEmpty() && !selectedIds.contains(recipeIdStr)) {
                continue;
            }

            ResourceLocation recipeId = ResourceLocation.tryParse(recipeIdStr);
            if (recipeId == null) {
                skipped.add(skipEntry(recipeIdStr, "invalid recipeId"));
                continue;
            }
            Optional<RecipeHolder<?>> holderOpt = server.getRecipeManager().byKey(recipeId);
            if (holderOpt.isEmpty()) {
                skipped.add(skipEntry(recipeIdStr, "recipe not found in active RecipeManager"));
                continue;
            }

            RecipeHolder<?> holder = holderOpt.get();
            EncodeResult encoded = encodeRecipe(holder, level, registries);
            if (encoded.skipReason != null) {
                skipped.add(skipEntry(recipeIdStr, encoded.skipReason));
                continue;
            }
            JsonElement expectedOutputs = candidate.get("outputs");
            if (expectedOutputs != null && !expectedOutputs.equals(encoded.details.get("outputs"))) {
                skipped.add(skipEntry(recipeIdStr, "live recipe output differs from the analyzed chain"));
                continue;
            }

            ItemStack patternStack = encoded.stack;
            if (matchesAny(patternStack, existingPatterns, level)) {
                JsonObject cov = Json.obj();
                cov.addProperty("recipeId", recipeIdStr);
                IPatternDetails pattern = PatternDetailsHelper.decodePattern(patternStack, level);
                boolean recognized = crafting.getCraftingFor(pattern.getPrimaryOutput().what()).stream()
                        .anyMatch(current -> current.getDefinition().equals(pattern.getDefinition()));
                cov.addProperty("reason", recognized ? "already_in_network" : "installed_in_provider");
                covered.add(cov);
                continue;
            }
            if (machine.hasOutput(patternStack, this)) {
                JsonObject cov = Json.obj();
                cov.addProperty("recipeId", recipeIdStr);
                cov.addProperty("reason", "already_in_output_slots");
                covered.add(cov);
                continue;
            }
            if (!includePreviouslyEmitted && machine.wasEmitted(patternStack, this)) {
                skipped.add(skipEntry(recipeIdStr, "previously_emitted_not_in_network"));
                continue;
            }
            if (steps.stream().anyMatch(s -> samePattern(s.pattern(), patternStack, level))) {
                continue;
            }

            steps.add(new PatternPlan.Step(recipeIdStr, patternStack, encoded.details));
        }

        return new PatternPlan(steps, covered, skipped);
    }

    @Override
    public PatternPlan.Check check(ServerPlayer player, String networkId, PatternPlan.Step step) {
        MinecraftServer server = player.serverLevel().getServer();
        ServerLevel level = player.serverLevel();
        IGrid grid = findGridByNetworkId(server, networkId);
        if (grid == null || !networkAvailable(grid)) {
            return PatternPlan.Check.NETWORK_UNAVAILABLE;
        }
        ResourceLocation recipeId = ResourceLocation.tryParse(step.recipeId());
        if (recipeId == null) {
            return PatternPlan.Check.RECIPE_CHANGED;
        }
        Optional<RecipeHolder<?>> holderOpt = server.getRecipeManager().byKey(recipeId);
        if (holderOpt.isEmpty()) {
            return PatternPlan.Check.RECIPE_CHANGED;
        }
        EncodeResult fresh = encodeRecipe(holderOpt.get(), level, server.registryAccess());
        if (fresh.skipReason != null || !fresh.details.equals(step.details())
                || !samePattern(fresh.stack, step.pattern(), level)) {
            return PatternPlan.Check.RECIPE_CHANGED;
        }
        List<ItemStack> existing = collectExistingPatternStacks(grid, level);
        if (matchesAny(step.pattern(), existing, level)) {
            return PatternPlan.Check.ALREADY_AVAILABLE;
        }
        return PatternPlan.Check.READY;
    }

    @Override
    public boolean samePattern(ItemStack first, ItemStack second, Level level) {
        if (first == null || second == null || first.isEmpty() || second.isEmpty()) {
            return false;
        }
        if (ItemStack.isSameItemSameComponents(first, second)) {
            return true;
        }
        IPatternDetails a = PatternDetailsHelper.decodePattern(first, level);
        IPatternDetails b = PatternDetailsHelper.decodePattern(second, level);
        if (a == null || b == null || a.getClass() != b.getClass()) {
            return false;
        }
        return a.getDefinition().equals(b.getDefinition());
    }

    private record EncodeResult(ItemStack stack, JsonObject details, String skipReason) {}

    @SuppressWarnings("unchecked")
    private static EncodeResult encodeRecipe(RecipeHolder<?> holder, Level level, HolderLookup.Provider registries) {
        Recipe<?> recipe = holder.value();
        String recipeId = holder.id().toString();

        if (recipe instanceof StonecutterRecipe) {
            return new EncodeResult(ItemStack.EMPTY, null, "stonecutting pattern encoding skipped in v0.6");
        }
        if (recipe instanceof SmithingRecipe) {
            return new EncodeResult(ItemStack.EMPTY, null, "smithing pattern encoding skipped in v0.6");
        }
        if (recipe instanceof CraftingRecipe craftingRecipe) {
            return encodeCrafting((RecipeHolder<CraftingRecipe>) holder, craftingRecipe, level, registries, recipeId);
        }
        if (recipe instanceof SmeltingRecipe smelting) {
            return encodeCooking(smelting, recipeId, "minecraft:furnace", level, registries);
        }
        if (recipe instanceof BlastingRecipe blasting) {
            return encodeCooking(blasting, recipeId, "minecraft:blast_furnace", level, registries);
        }
        if (recipe instanceof InscriberRecipe inscriber) {
            return encodeInscriber(inscriber, recipeId, level, registries);
        }
        return new EncodeResult(ItemStack.EMPTY, null,
                "unsupported recipe type: " + BuiltInRegistries.RECIPE_TYPE.getKey(recipe.getType()));
    }

    private static EncodeResult encodeCrafting(
            RecipeHolder<CraftingRecipe> holder,
            CraftingRecipe recipe,
            Level level,
            HolderLookup.Provider registries,
            String recipeId
    ) {
        ItemStack result = recipe.getResultItem(registries);
        if (result.isEmpty()) {
            return new EncodeResult(ItemStack.EMPTY, null, "crafting recipe has empty output");
        }
        ItemStack[] grid = new ItemStack[9];
        for (int i = 0; i < 9; i++) grid[i] = ItemStack.EMPTY;

        if (recipe instanceof ShapedRecipe shaped) {
            int width = shaped.getWidth();
            int height = shaped.getHeight();
            if (width > 3 || height > 3) {
                return new EncodeResult(ItemStack.EMPTY, null, "shaped recipe exceeds 3x3 grid");
            }
            NonNullList<Ingredient> ingredients = shaped.getIngredients();
            for (int row = 0; row < height; row++) {
                for (int col = 0; col < width; col++) {
                    int srcIdx = row * width + col;
                    if (srcIdx >= ingredients.size()) continue;
                    Ingredient ing = ingredients.get(srcIdx);
                    if (ing.isEmpty()) continue;
                    ItemStack choice = resolveCraftingIngredient(ing);
                    if (choice.isEmpty()) {
                        return new EncodeResult(ItemStack.EMPTY, null, "unresolved shaped ingredient at slot " + srcIdx);
                    }
                    grid[row * 3 + col] = choice;
                }
            }
        } else if (recipe instanceof ShapelessRecipe shapeless) {
            NonNullList<Ingredient> ingredients = shapeless.getIngredients();
            if (ingredients.size() > 9) {
                return new EncodeResult(ItemStack.EMPTY, null, "shapeless recipe exceeds 9 inputs");
            }
            for (int i = 0; i < ingredients.size(); i++) {
                Ingredient ing = ingredients.get(i);
                if (ing.isEmpty()) continue;
                ItemStack choice = resolveCraftingIngredient(ing);
                if (choice.isEmpty()) {
                    return new EncodeResult(ItemStack.EMPTY, null, "unresolved shapeless ingredient at index " + i);
                }
                grid[i] = choice;
            }
        } else {
            return new EncodeResult(ItemStack.EMPTY, null, "special crafting recipe is not supported");
        }

        CraftingInput actual = CraftingInput.ofPositioned(3, 3, Arrays.asList(grid)).input();
        if (!recipe.matches(actual, level) || !ItemStack.matches(result, recipe.assemble(actual, registries))) {
            return new EncodeResult(ItemStack.EMPTY, null, "chosen grid does not reproduce the recipe output");
        }
        ItemStack encoded = PatternDetailsHelper.encodeCraftingPattern(holder, grid, result.copy(), false, false);
        IPatternDetails decoded = PatternDetailsHelper.decodePattern(encoded, level);
        if (!(decoded instanceof AECraftingPattern crafting) || crafting.canSubstitute() || crafting.canSubstituteFluids()
                || !sameStacks(decoded.getOutputs(), List.of(GenericStack.fromItemStack(result)))
                || !sameInputs(decoded, Arrays.stream(grid).filter(stack -> !stack.isEmpty())
                        .map(GenericStack::fromItemStack).toList())) {
            return new EncodeResult(ItemStack.EMPTY, null, "encoded crafting pattern failed AE2 decode verification");
        }

        JsonObject details = Json.obj();
        details.addProperty("recipeId", recipeId);
        details.addProperty("patternKind", "crafting");
        details.addProperty("recommendedMachine", "ae2:molecular_assembler");
        details.addProperty("recipeType", BuiltInRegistries.RECIPE_TYPE.getKey(recipe.getType()).toString());
        details.addProperty("recipeSerializer", BuiltInRegistries.RECIPE_SERIALIZER.getKey(recipe.getSerializer()).toString());
        JsonArray layout = new JsonArray();
        for (ItemStack stack : grid) {
            if (stack.isEmpty()) layout.add(com.google.gson.JsonNull.INSTANCE);
            else layout.add(describeStack(GenericStack.fromItemStack(stack)));
        }
        details.add("layout", layout);
        details.add("outputs", describeStacks(decoded.getOutputs()));
        details.addProperty("outputItemId", BuiltInRegistries.ITEM.getKey(result.getItem()).toString());
        details.addProperty("outputCount", result.getCount());
        return new EncodeResult(encoded, details, null);
    }

    private static EncodeResult encodeCooking(
            AbstractCookingRecipe recipe,
            String recipeId,
            String machineId,
            Level level,
            HolderLookup.Provider registries
    ) {
        ItemStack result = recipe.getResultItem(registries);
        if (result.isEmpty() || recipe.getIngredients().isEmpty()) {
            return new EncodeResult(ItemStack.EMPTY, null, "cooking recipe missing input or output");
        }
        ItemStack input = resolveIngredient(recipe.getIngredients().getFirst());
        if (input.isEmpty()) {
            return new EncodeResult(ItemStack.EMPTY, null, "cooking input has no unambiguous item choice");
        }
        SingleRecipeInput actual = new SingleRecipeInput(input);
        if (!recipe.matches(actual, level) || !ItemStack.matches(result, recipe.assemble(actual, registries))) {
            return new EncodeResult(ItemStack.EMPTY, null, "chosen input does not reproduce the cooking output");
        }
        List<GenericStack> inputs = List.of(GenericStack.fromItemStack(input));
        List<GenericStack> outputs = List.of(GenericStack.fromItemStack(result.copy()));
        ItemStack encoded = PatternDetailsHelper.encodeProcessingPattern(inputs, outputs);
        if (!verifyProcessing(encoded, inputs, outputs, level)) {
            return new EncodeResult(ItemStack.EMPTY, null, "encoded cooking pattern failed AE2 decode verification");
        }

        JsonObject details = Json.obj();
        details.addProperty("recipeId", recipeId);
        details.addProperty("patternKind", "processing");
        details.addProperty("recommendedMachine", machineId);
        details.addProperty("recipeType", BuiltInRegistries.RECIPE_TYPE.getKey(recipe.getType()).toString());
        details.add("inputs", describeStacks(inputs));
        details.add("outputs", describeStacks(outputs));
        details.addProperty("outputItemId", BuiltInRegistries.ITEM.getKey(result.getItem()).toString());
        details.addProperty("outputCount", result.getCount());
        return new EncodeResult(encoded, details, null);
    }

    private static EncodeResult encodeInscriber(
            InscriberRecipe recipe,
            String recipeId,
            Level level,
            HolderLookup.Provider registries
    ) {
        ItemStack result = recipe.getResultItem(registries);
        if (result.isEmpty()) {
            return new EncodeResult(ItemStack.EMPTY, null, "inscriber recipe has empty output");
        }
        List<GenericStack> inputs = new ArrayList<>();
        JsonArray conditions = new JsonArray();
        boolean consumePlates = recipe.getProcessType() == InscriberProcessType.PRESS;

        ItemStack middle = resolveIngredient(recipe.getMiddleInput());
        ItemStack top = resolveIngredient(recipe.getTopOptional());
        ItemStack bottom = resolveIngredient(recipe.getBottomOptional());
        if (middle.isEmpty() || (!recipe.getTopOptional().isEmpty() && top.isEmpty())
                || (!recipe.getBottomOptional().isEmpty() && bottom.isEmpty())) {
            return new EncodeResult(ItemStack.EMPTY, null, "inscriber input or press has no unambiguous item choice");
        }
        inputs.add(GenericStack.fromItemStack(middle));
        if (consumePlates) {
            if (!top.isEmpty()) inputs.add(GenericStack.fromItemStack(top));
            if (!bottom.isEmpty()) inputs.add(GenericStack.fromItemStack(bottom));
        } else {
            addPressCondition(top, conditions, "top");
            addPressCondition(bottom, conditions, "bottom");
        }
        List<GenericStack> outputs = List.of(GenericStack.fromItemStack(result.copy()));
        ItemStack encoded = PatternDetailsHelper.encodeProcessingPattern(inputs, outputs);
        if (!verifyProcessing(encoded, inputs, outputs, level)) {
            return new EncodeResult(ItemStack.EMPTY, null, "encoded inscriber pattern failed AE2 decode verification");
        }

        JsonObject details = Json.obj();
        details.addProperty("recipeId", recipeId);
        details.addProperty("patternKind", "processing");
        details.addProperty("recommendedMachine", "ae2:inscriber");
        details.addProperty("recipeType", BuiltInRegistries.RECIPE_TYPE.getKey(recipe.getType()).toString());
        details.addProperty("processType", recipe.getProcessType().name().toLowerCase(java.util.Locale.ROOT));
        details.add("equipmentConditions", conditions);
        details.add("inputs", describeStacks(inputs));
        details.add("outputs", describeStacks(outputs));
        details.addProperty("outputItemId", BuiltInRegistries.ITEM.getKey(result.getItem()).toString());
        details.addProperty("outputCount", result.getCount());
        return new EncodeResult(encoded, details, null);
    }

    private static ItemStack resolveIngredient(Ingredient ingredient) {
        if (ingredient.isEmpty()) return ItemStack.EMPTY;
        ItemStack selected = ItemStack.EMPTY;
        for (ItemStack option : ingredient.getItems()) {
            if (option.isEmpty() || !ingredient.test(option)) continue;
            if (!selected.isEmpty() && !ItemStack.isSameItemSameComponents(selected, option)) return ItemStack.EMPTY;
            selected = option.copyWithCount(1);
        }
        return selected;
    }

    private static ItemStack resolveCraftingIngredient(Ingredient ingredient) {
        return Arrays.stream(ingredient.getItems()).filter(stack -> !stack.isEmpty() && ingredient.test(stack))
                .findFirst().map(stack -> stack.copyWithCount(1)).orElse(ItemStack.EMPTY);
    }

    private static void addPressCondition(ItemStack stack, JsonArray conditions, String slotName) {
        if (stack.isEmpty()) return;
        JsonObject cond = describeStack(GenericStack.fromItemStack(stack));
        cond.addProperty("slot", slotName);
        cond.addProperty("consumed", false);
        conditions.add(cond);
    }

    private static JsonArray describeStacks(List<GenericStack> stacks) {
        JsonArray result = new JsonArray();
        for (GenericStack stack : stacks) result.add(describeStack(stack));
        return result;
    }

    private static JsonObject describeStack(GenericStack stack) {
        JsonObject result = Json.obj();
        result.addProperty("itemId", stack.what().getId().toString());
        result.addProperty("count", stack.amount());
        if (stack.what() instanceof AEItemKey item) {
            String components = BlockInspector.componentsKey(item.getReadOnlyStack());
            if (components != null) result.addProperty("componentsKey", components);
        }
        return result;
    }

    private static boolean verifyProcessing(ItemStack encoded, List<GenericStack> inputs,
                                            List<GenericStack> outputs, Level level) {
        return PatternDetailsHelper.decodePattern(encoded, level) instanceof AEProcessingPattern pattern
                && inputs.equals(pattern.getSparseInputs()) && outputs.equals(pattern.getSparseOutputs())
                && sameInputs(pattern, inputs) && sameStacks(pattern.getOutputs(), outputs);
    }

    private static boolean sameInputs(IPatternDetails pattern, List<GenericStack> expected) {
        List<GenericStack> actual = new ArrayList<>();
        for (IPatternDetails.IInput input : pattern.getInputs()) {
            GenericStack[] choices = input.getPossibleInputs();
            if (choices.length == 0 || choices[0] == null) return false;
            actual.add(new GenericStack(choices[0].what(), choices[0].amount() * input.getMultiplier()));
        }
        return sameStacks(actual, expected);
    }

    private static boolean sameStacks(List<GenericStack> first, List<GenericStack> second) {
        return totals(first).equals(totals(second));
    }

    private static Map<appeng.api.stacks.AEKey, Long> totals(List<GenericStack> stacks) {
        Map<appeng.api.stacks.AEKey, Long> result = new LinkedHashMap<>();
        for (GenericStack stack : stacks) result.merge(stack.what(), stack.amount(), Long::sum);
        return result;
    }

    private static IGrid findGridByNetworkId(MinecraftServer server, String networkId) {
        if (networkId == null || !networkId.startsWith("ae2:")) return null;
        String rest = networkId.substring(4);
        int lastColon = rest.lastIndexOf(':');
        if (lastColon <= 0 || lastColon >= rest.length() - 1) return null;
        String dimStr = rest.substring(0, lastColon);
        String coordsStr = rest.substring(lastColon + 1);
        String[] parts = coordsStr.split(",");
        if (parts.length != 3) return null;
        ResourceLocation dimRl = ResourceLocation.tryParse(dimStr);
        if (dimRl == null) return null;
        ServerLevel level = server.getLevel(ResourceKey.create(Registries.DIMENSION, dimRl));
        if (level == null) return null;
        BlockPos pos;
        try {
            pos = new BlockPos(Integer.parseInt(parts[0].trim()), Integer.parseInt(parts[1].trim()), Integer.parseInt(parts[2].trim()));
        } catch (NumberFormatException e) {
            return null;
        }
        LevelChunk chunk = level.getChunkSource().getChunkNow(pos.getX() >> 4, pos.getZ() >> 4);
        if (chunk == null) return null;
        IInWorldGridNodeHost host = GridHelper.getNodeHost(level, pos);
        if (host == null) return null;
        Set<IGrid> matches = Collections.newSetFromMap(new IdentityHashMap<>());
        addMatchingGrid(matches, host.getGridNode(null), networkId);
        for (Direction dir : Direction.values()) {
            addMatchingGrid(matches, host.getGridNode(dir), networkId);
        }
        if (host instanceof IPartHost partHost) {
            for (Direction dir : Direction.values()) {
                IPart part = partHost.getPart(dir);
                if (part != null) addMatchingGrid(matches, part.getGridNode(), networkId);
            }
        }
        return matches.size() == 1 ? matches.iterator().next() : null;
    }

    private static void addMatchingGrid(Set<IGrid> matches, IGridNode node, String networkId) {
        if (node == null || node.getGrid() == null) return;
        IGrid grid = node.getGrid();
        if (networkId.equals(Ae2StorageNetworkApi.currentNetworkId(grid))) matches.add(grid);
    }

    private static boolean networkAvailable(IGrid grid) {
        return grid.getCraftingService() != null && grid.getEnergyService().isNetworkPowered() && grid.getPivot() != null
                && grid.getPivot().isOnline();
    }

    private static List<ItemStack> collectExistingPatternStacks(IGrid grid, Level level) {
        List<ItemStack> result = new ArrayList<>();
        Set<IPatternDetails> seen = Collections.newSetFromMap(new IdentityHashMap<>());
        Set<Object> visitedOwners = Collections.newSetFromMap(new IdentityHashMap<>());
        for (IGridNode node : grid.getNodes()) {
            Object owner = node.getOwner();
            if (owner == null || !visitedOwners.add(owner)) continue;
            List<IPatternDetails> pats = null;
            if (owner instanceof PatternProviderLogicHost host && host.getLogic() != null) {
                pats = host.getLogic().getAvailablePatterns();
            } else if (owner instanceof ICraftingProvider cp) {
                pats = cp.getAvailablePatterns();
            }
            if (pats == null) continue;
            for (IPatternDetails pat : pats) {
                if (pat == null || !seen.add(pat)) continue;
                AEItemKey def = pat.getDefinition();
                if (def != null) result.add(def.toStack());
            }
        }
        ICraftingService crafting = grid.getCraftingService();
        if (crafting != null) {
            for (var key : crafting.getCraftables(appeng.api.storage.AEKeyFilter.none())) {
                for (IPatternDetails pat : crafting.getCraftingFor(key)) {
                    if (pat == null || !seen.add(pat)) continue;
                    AEItemKey def = pat.getDefinition();
                    if (def != null) result.add(def.toStack());
                }
            }
        }
        return result;
    }

    private boolean matchesAny(ItemStack target, List<ItemStack> existing, Level level) {
        for (ItemStack stack : existing) {
            if (samePattern(target, stack, level)) return true;
        }
        return false;
    }

    private static JsonObject skipEntry(String recipeId, String reason) {
        JsonObject o = Json.obj();
        o.addProperty("recipeId", recipeId);
        o.addProperty("reason", reason);
        return o;
    }

    private static Set<String> parseStringSet(JsonElement el) {
        Set<String> set = new java.util.HashSet<>();
        if (el == null || !el.isJsonArray()) return set;
        for (JsonElement item : el.getAsJsonArray()) {
            if (item.isJsonPrimitive() && item.getAsJsonPrimitive().isString()) {
                String s = item.getAsString().trim();
                if (!s.isEmpty()) set.add(s);
            }
        }
        return set;
    }
}
