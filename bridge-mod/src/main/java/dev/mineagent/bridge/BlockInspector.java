package dev.mineagent.bridge;

import com.google.gson.JsonArray;
import com.google.gson.JsonNull;
import com.google.gson.JsonObject;
import dev.mineagent.bridge.client.ClientApi;
import dev.mineagent.bridge.storage.StorageNetworkApi;
import net.minecraft.core.BlockPos;
import net.minecraft.core.Direction;
import net.minecraft.core.Holder;
import net.minecraft.core.component.DataComponents;
import net.minecraft.core.registries.BuiltInRegistries;
import net.minecraft.core.registries.Registries;
import net.minecraft.nbt.CompoundTag;
import net.minecraft.nbt.Tag;
import net.minecraft.resources.ResourceKey;
import net.minecraft.resources.ResourceLocation;
import net.minecraft.server.MinecraftServer;
import net.minecraft.server.level.ServerLevel;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.world.Container;
import net.minecraft.world.RandomizableContainer;
import net.minecraft.world.WorldlyContainer;
import net.minecraft.world.entity.EquipmentSlot;
import net.minecraft.world.entity.player.Inventory;
import net.minecraft.world.inventory.ContainerData;
import net.minecraft.world.item.ItemStack;
import net.minecraft.world.item.enchantment.Enchantment;
import net.minecraft.world.item.enchantment.ItemEnchantments;
import net.minecraft.world.level.Level;
import net.minecraft.world.level.block.AbstractFurnaceBlock;
import net.minecraft.world.level.block.BarrelBlock;
import net.minecraft.world.level.block.ChestBlock;
import net.minecraft.world.level.block.DispenserBlock;
import net.minecraft.world.level.block.DropperBlock;
import net.minecraft.world.level.block.HopperBlock;
import net.minecraft.world.level.block.LeverBlock;
import net.minecraft.world.level.block.ShulkerBoxBlock;
import net.minecraft.world.level.block.entity.AbstractFurnaceBlockEntity;
import net.minecraft.world.level.block.entity.BarrelBlockEntity;
import net.minecraft.world.level.block.entity.BaseContainerBlockEntity;
import net.minecraft.world.level.block.entity.BlastFurnaceBlockEntity;
import net.minecraft.world.level.block.entity.BlockEntity;
import net.minecraft.world.level.block.entity.ChestBlockEntity;
import net.minecraft.world.level.block.entity.DispenserBlockEntity;
import net.minecraft.world.level.block.entity.DropperBlockEntity;
import net.minecraft.world.level.block.entity.HopperBlockEntity;
import net.minecraft.world.level.block.entity.ShulkerBoxBlockEntity;
import net.minecraft.world.level.block.entity.SmokerBlockEntity;
import net.minecraft.world.level.block.state.BlockState;
import net.minecraft.world.level.block.state.properties.ChestType;
import net.minecraft.world.phys.Vec3;
import net.neoforged.neoforge.capabilities.Capabilities;
import net.neoforged.neoforge.energy.IEnergyStorage;
import net.neoforged.neoforge.fluids.FluidStack;
import net.neoforged.neoforge.fluids.capability.IFluidHandler;
import net.neoforged.neoforge.items.IItemHandler;
import net.neoforged.neoforge.items.VanillaHopperItemHandler;
import net.neoforged.neoforge.items.wrapper.InvWrapper;
import net.neoforged.neoforge.items.wrapper.SidedInvWrapper;

import java.lang.reflect.Field;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashMap;
import java.util.IdentityHashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * Read-only single-block capability/machine inspector and structured player equipment reader.
 * Never force-loads chunks, mutates world state, or triggers loot generation.
 */
public final class BlockInspector {
    private static final int MAX_SLOTS_PER_VIEW = 512;
    private static final int MAX_TANKS_PER_VIEW = 64;
    private static final Direction[] SIDES = {
            null, Direction.UP, Direction.DOWN, Direction.NORTH, Direction.SOUTH, Direction.EAST, Direction.WEST
    };

    private static final Field FURNACE_DATA_FIELD = findFurnaceDataField();
    private static final Field SIDED_INV_CONTAINER_FIELD = findFieldByType(SidedInvWrapper.class, WorldlyContainer.class);
    private static final Field SIDED_INV_SIDE_FIELD = findFieldByType(SidedInvWrapper.class, Direction.class);

    private BlockInspector() {}

    private static Field findFieldByType(Class<?> owner, Class<?> targetType) {
        for (Field f : owner.getDeclaredFields()) {
            if (targetType.isAssignableFrom(f.getType())) {
                try {
                    f.setAccessible(true);
                    return f;
                } catch (Throwable ignored) {
                    return null;
                }
            }
        }
        return null;
    }

    private static Field findFurnaceDataField() {
        return findFieldByType(AbstractFurnaceBlockEntity.class, ContainerData.class);
    }

    /** Proven backing-container + exact slot-index mapping key for safe deduplication. */
    private static final class ContainerSlotKey {
        final Container container;
        final int[] slots;

        ContainerSlotKey(Container container, int[] slots) {
            this.container = container;
            this.slots = slots;
        }

        @Override
        public boolean equals(Object obj) {
            if (this == obj) return true;
            if (!(obj instanceof ContainerSlotKey other)) return false;
            return this.container == other.container && Arrays.equals(this.slots, other.slots);
        }

        @Override
        public int hashCode() {
            return 31 * System.identityHashCode(container) + Arrays.hashCode(slots);
        }
    }

    private static int[] sequentialSlots(int size) {
        int clamped = Math.max(0, size);
        int[] out = new int[clamped];
        for (int i = 0; i < clamped; i++) {
            out[i] = i;
        }
        return out;
    }

    private static ContainerSlotKey extractContainerSlotKey(IItemHandler handler) {
        try {
            // R2a: Trust standard InvWrapper and NeoForge's VanillaHopperItemHandler (extends InvWrapper);
            // keep unknown custom InvWrapper subclasses unrecognized to avoid double-counting modded blocks.
            if (handler.getClass() == InvWrapper.class || handler.getClass() == VanillaHopperItemHandler.class) {
                InvWrapper iw = (InvWrapper) handler;
                Container c = iw.getInv();
                if (c != null) {
                    return new ContainerSlotKey(c, sequentialSlots(c.getContainerSize()));
                }
            }
            if (handler.getClass() == SidedInvWrapper.class
                    && SIDED_INV_CONTAINER_FIELD != null
                    && SIDED_INV_SIDE_FIELD != null) {
                SidedInvWrapper sw = (SidedInvWrapper) handler;
                WorldlyContainer wc = (WorldlyContainer) SIDED_INV_CONTAINER_FIELD.get(sw);
                Direction side = (Direction) SIDED_INV_SIDE_FIELD.get(sw);
                if (wc != null) {
                    int[] slots = side != null ? wc.getSlotsForFace(side) : sequentialSlots(wc.getContainerSize());
                    if (slots != null) {
                        return new ContainerSlotKey(wc, slots.clone());
                    }
                }
            }
        } catch (Throwable ignored) {
            return null;
        }
        return null;
    }

    /** M5.4: Structured read-only snapshot of player equipment slots. */
    public static JsonObject readPlayerEquipment(ServerPlayer player) {
        Inventory inv = player.getInventory();
        int selected = inv.selected;

        JsonObject out = Json.obj();
        out.addProperty("available", true);
        out.addProperty("selectedHotbarSlot", selected);

        JsonArray slots = Json.arr();
        slots.add(readEquipmentSlot("mainhand", selected, true, () -> inv.items.get(selected)));
        slots.add(readEquipmentSlot("offhand", null, false, () -> player.getItemBySlot(EquipmentSlot.OFFHAND)));
        slots.add(readEquipmentSlot("head", null, false, () -> player.getItemBySlot(EquipmentSlot.HEAD)));
        slots.add(readEquipmentSlot("chest", null, false, () -> player.getItemBySlot(EquipmentSlot.CHEST)));
        slots.add(readEquipmentSlot("legs", null, false, () -> player.getItemBySlot(EquipmentSlot.LEGS)));
        slots.add(readEquipmentSlot("feet", null, false, () -> player.getItemBySlot(EquipmentSlot.FEET)));
        out.add("slots", slots);
        return out;
    }

    @FunctionalInterface
    private interface StackSupplier {
        ItemStack get();
    }

    private static JsonObject readEquipmentSlot(
            String slotName,
            Integer hotbarSlot,
            boolean referencesHotbarSlot,
            StackSupplier supplier
    ) {
        JsonObject slot = Json.obj();
        slot.addProperty("slot", slotName);
        if (hotbarSlot != null) {
            slot.addProperty("hotbarSlot", hotbarSlot);
        }
        if (referencesHotbarSlot) {
            slot.addProperty("referencesHotbarSlot", true);
        }
        try {
            ItemStack stack = supplier.get();
            if (stack == null || stack.isEmpty()) {
                slot.addProperty("status", "empty");
                slot.add("item", JsonNull.INSTANCE);
                return slot;
            }
            slot.addProperty("status", "occupied");
            slot.add("item", snapshotEquipmentItem(stack));
            return slot;
        } catch (Throwable t) {
            slot.addProperty("status", "unreadable");
            slot.add("item", JsonNull.INSTANCE);
            slot.addProperty("reason", t.getClass().getSimpleName() + ": " + safeMsg(t));
            return slot;
        }
    }

    private static JsonObject snapshotEquipmentItem(ItemStack stack) {
        JsonObject item = Json.obj();
        String itemId = String.valueOf(BuiltInRegistries.ITEM.getKey(stack.getItem()));
        item.addProperty("itemId", itemId);
        item.addProperty("count", stack.getCount());
        String displayName = stack.getHoverName().getString();
        if (!displayName.isEmpty() && !displayName.equals(itemId)) {
            item.addProperty("displayName", displayName);
        }
        String compKey = componentsKey(stack);
        if (compKey != null) {
            item.addProperty("componentsKey", compKey);
        }

        boolean unbreakable = stack.has(DataComponents.UNBREAKABLE);
        int maxDmg = stack.getMaxDamage();
        if (unbreakable) {
            item.addProperty("damageable", false);
            item.addProperty("unbreakable", true);
            item.add("damage", JsonNull.INSTANCE);
            if (maxDmg > 0) {
                item.addProperty("maxDamage", maxDmg);
            } else {
                item.add("maxDamage", JsonNull.INSTANCE);
            }
            item.add("remainingDurability", JsonNull.INSTANCE);
        } else if (stack.isDamageableItem() || maxDmg > 0) {
            int dmg = stack.getDamageValue();
            item.addProperty("damageable", true);
            item.addProperty("damage", dmg);
            item.addProperty("maxDamage", maxDmg);
            item.addProperty("remainingDurability", Math.max(0, maxDmg - dmg));
        } else {
            item.addProperty("damageable", false);
            item.add("damage", JsonNull.INSTANCE);
            item.add("maxDamage", JsonNull.INSTANCE);
            item.add("remainingDurability", JsonNull.INSTANCE);
        }

        JsonArray enchArr = Json.arr();
        ItemEnchantments ench = stack.getOrDefault(DataComponents.ENCHANTMENTS, ItemEnchantments.EMPTY);
        if (ench.isEmpty()) {
            ench = stack.getOrDefault(DataComponents.STORED_ENCHANTMENTS, ItemEnchantments.EMPTY);
        }
        for (Holder<Enchantment> holder : ench.keySet()) {
            int lvl = ench.getLevel(holder);
            JsonObject eo = Json.obj();
            eo.addProperty("id", holder.unwrapKey().map(k -> k.location().toString()).orElse("unknown"));
            eo.addProperty("level", lvl);
            enchArr.add(eo);
        }
        item.add("enchantments", enchArr);
        return item;
    }

    /** M5.1 + M5.2 + M5.3: Read-only crosshair or coordinate single-block inspection. */
    public static JsonObject inspectBlock(JsonObject args) {
        boolean hasX = args.has("x") && !args.get("x").isJsonNull();
        boolean hasY = args.has("y") && !args.get("y").isJsonNull();
        boolean hasZ = args.has("z") && !args.get("z").isJsonNull();
        if (hasX || hasY || hasZ) {
            if (!hasX || !hasY || !hasZ) {
                throw new IllegalArgumentException(
                        "x, y, and z must all be provided together, or all omitted for crosshair inspection");
            }
        }

        String playerName = Json.str(args, "player", null);
        String requestedDim = Json.str(args, "dimension", null);
        String expectedBlockId = Json.str(args, "expectedBlockId", null);

        final String targetSource;
        final int tx;
        final int ty;
        final int tz;
        final String face;
        final String clientDim;
        final String clientBlockId;

        if (!hasX) {
            targetSource = "crosshair";
            ClientApi client = ClientSupport.get();
            JsonObject lookingAt = client != null ? Json.sub(client.clientInfo(), "lookingAt") : null;
            if (lookingAt == null) {
                return missResult("crosshair", "no_block_targeted",
                        "Crosshair is not pointing at a block; aim at a block and try again.");
            }
            tx = Json.i(lookingAt, "x", 0);
            ty = Json.i(lookingAt, "y", 0);
            tz = Json.i(lookingAt, "z", 0);
            face = Json.str(lookingAt, "face", null);
            clientDim = Json.str(lookingAt, "dimension", null);
            clientBlockId = Json.str(lookingAt, "blockId", null);
        } else {
            targetSource = "coordinates";
            tx = Json.i(args, "x", 0);
            ty = Json.i(args, "y", 0);
            tz = Json.i(args, "z", 0);
            face = null;
            clientDim = null;
            clientBlockId = null;
        }

        return GameBridge.onServer(() -> {
            MinecraftServer server = GameBridge.server();
            if (server.isPublished()) {
                throw new IllegalStateException(
                        "world is open to LAN; MineAgent inspection is disabled outside private singleplayer");
            }
            ServerPlayer player = GameBridge.player(playerName);
            String playerDim = player.level().dimension().location().toString();
            JsonObject posObj = posJson(tx, ty, tz);

            final String dimStr;
            final ServerLevel level;
            final boolean sameDimension;
            final Double distance;

            if ("crosshair".equals(targetSource)) {
                if (requestedDim != null && !requestedDim.isBlank()) {
                    String reqTrimmed = requestedDim.trim();
                    if ((clientDim != null && !reqTrimmed.equals(clientDim)) || !reqTrimmed.equals(playerDim)) {
                        JsonObject miss = baseResult(targetSource, false, "crosshair_dimension_mismatch",
                                "Requested dimension conflicts with the crosshair target or player's current dimension; re-aim or pass explicit x/y/z coordinates.");
                        miss.addProperty("dimension", playerDim);
                        miss.add("position", posObj);
                        addNullableStr(miss, "face", face);
                        miss.addProperty("sameDimension", false);
                        miss.add("distance", JsonNull.INSTANCE);
                        miss.addProperty("loaded", false);
                        return miss;
                    }
                }
                if (clientDim != null && !clientDim.equals(playerDim)) {
                    JsonObject miss = baseResult(targetSource, false, "crosshair_stale_dimension",
                            "Crosshair target belongs to another dimension after a dimension change; re-aim at a block in your current dimension.");
                    miss.addProperty("dimension", clientDim);
                    miss.add("position", posObj);
                    addNullableStr(miss, "face", face);
                    miss.addProperty("sameDimension", false);
                    miss.add("distance", JsonNull.INSTANCE);
                    miss.addProperty("loaded", false);
                    return miss;
                }

                dimStr = playerDim;
                level = player.serverLevel();
                sameDimension = true;
                Vec3 eye = player.getEyePosition();
                distance = GameBridge.round(eye.distanceTo(new Vec3(tx + 0.5, ty + 0.5, tz + 0.5)));

                double cx = Math.max(tx, Math.min(eye.x, tx + 1.0));
                double cy = Math.max(ty, Math.min(eye.y, ty + 1.0));
                double cz = Math.max(tz, Math.min(eye.z, tz + 1.0));
                double closestDist = eye.distanceTo(new Vec3(cx, cy, cz));
                double maxReach = player.blockInteractionRange() + 0.5;
                if (closestDist > maxReach) {
                    JsonObject miss = baseResult(targetSource, false, "crosshair_out_of_range",
                            "Crosshair target is out of block interaction range; move closer and re-aim.");
                    miss.addProperty("dimension", dimStr);
                    miss.add("position", posObj);
                    addNullableStr(miss, "face", face);
                    miss.addProperty("sameDimension", true);
                    addNullableNum(miss, "distance", distance);
                    miss.addProperty("loaded", level.isLoaded(new BlockPos(tx, ty, tz)));
                    return miss;
                }
            } else {
                dimStr = requestedDim != null && !requestedDim.isBlank()
                        ? requestedDim.trim()
                        : playerDim;
                ResourceLocation dimRl = ResourceLocation.tryParse(dimStr);
                level = dimRl == null
                        ? null
                        : server.getLevel(ResourceKey.create(Registries.DIMENSION, dimRl));
                if (level == null) {
                    JsonObject miss = baseResult(targetSource, false, "unknown_dimension",
                            "Unknown or unloaded dimension: " + dimStr);
                    miss.addProperty("dimension", dimStr);
                    miss.add("position", posObj);
                    addNullableStr(miss, "face", face);
                    miss.addProperty("sameDimension", false);
                    miss.add("distance", JsonNull.INSTANCE);
                    miss.addProperty("loaded", false);
                    return miss;
                }
                sameDimension = player.level().dimension().equals(level.dimension());
                distance = sameDimension
                        ? GameBridge.round(player.getEyePosition().distanceTo(new Vec3(tx + 0.5, ty + 0.5, tz + 0.5)))
                        : null;
            }

            BlockPos pos = new BlockPos(tx, ty, tz);
            if (!level.isLoaded(pos)) {
                JsonObject miss = baseResult(targetSource, false, "chunk_unloaded",
                        "Target block chunk is not currently loaded.");
                miss.addProperty("dimension", dimStr);
                miss.add("position", posObj);
                addNullableStr(miss, "face", face);
                miss.addProperty("sameDimension", sameDimension);
                addNullableNum(miss, "distance", distance);
                miss.addProperty("loaded", false);
                return miss;
            }

            BlockState state = level.getBlockState(pos);
            String blockId = String.valueOf(BuiltInRegistries.BLOCK.getKey(state.getBlock()));
            String blockName = state.getBlock().getName().getString();
            String prevBlockId = expectedBlockId != null && !expectedBlockId.isBlank()
                    ? expectedBlockId.trim()
                    : clientBlockId;

            if (state.isAir() && ("crosshair".equals(targetSource)
                    || (prevBlockId != null && !prevBlockId.equals(blockId)))) {
                JsonObject miss = baseResult(targetSource, false, "block_removed",
                        "Target block was removed or is now air; re-aim or refresh coordinates.");
                miss.addProperty("dimension", dimStr);
                miss.add("position", posObj);
                addNullableStr(miss, "face", face);
                miss.addProperty("sameDimension", sameDimension);
                addNullableNum(miss, "distance", distance);
                miss.addProperty("loaded", true);
                miss.addProperty("blockId", blockId);
                miss.addProperty("blockName", blockName);
                miss.addProperty("hasBlockEntity", false);
                miss.addProperty("resampled", true);
                addNullableStr(miss, "previousBlockId", prevBlockId);
                return miss;
            }

            boolean resampled = prevBlockId != null && !prevBlockId.equals(blockId);
            BlockEntity be = level.getBlockEntity(pos);
            String skipReason = be != null ? checkContainerSafety(level, be) : null;
            List<String> warnings = new ArrayList<>();

            JsonArray itemViews = Json.arr();
            JsonArray fluidViews = Json.arr();
            JsonArray energyViews = Json.arr();

            boolean isDoubleChest = state.getBlock() instanceof ChestBlock
                    && state.hasProperty(ChestBlock.TYPE)
                    && state.getValue(ChestBlock.TYPE) != ChestType.SINGLE;

            JsonObject doubleChestMeta = null;
            if (isDoubleChest) {
                Direction partnerDir = ChestBlock.getConnectedDirection(state);
                BlockPos partnerPos = pos.relative(partnerDir);
                BlockPos first = comparePos(pos, partnerPos) <= 0 ? pos : partnerPos;
                BlockPos second = first.equals(pos) ? partnerPos : pos;
                String canonicalId = "double_chest:" + dimStr + ":"
                        + first.getX() + "," + first.getY() + "," + first.getZ() + "|"
                        + second.getX() + "," + second.getY() + "," + second.getZ();

                boolean partnerLoaded = level.isLoaded(partnerPos);
                String firstSkip = null;
                String secondSkip = null;
                boolean partial = false;

                JsonArray combinedSlots = Json.arr();
                Map<String, JsonObject> agg = new LinkedHashMap<>();
                int totalSlots = 0;
                int occupiedSlots = 0;

                BlockPos[] halves = { first, second };
                for (int h = 0; h < 2; h++) {
                    BlockPos hp = halves[h];
                    int offset = h * 27;
                    if (!level.isLoaded(hp)) {
                        partial = true;
                        if (h == 0) firstSkip = "chunk_unloaded";
                        else secondSkip = "chunk_unloaded";
                        warnings.add("Double chest half at " + hp.getX() + "," + hp.getY() + "," + hp.getZ() + " is unloaded.");
                        continue;
                    }
                    BlockEntity hbe = level.getBlockEntity(hp);
                    if (!(hbe instanceof ChestBlockEntity cbe)) {
                        partial = true;
                        if (h == 0) firstSkip = "missing_block_entity";
                        else secondSkip = "missing_block_entity";
                        continue;
                    }
                    String hSkip = checkContainerSafety(level, cbe);
                    if (hSkip != null) {
                        partial = true;
                        if (h == 0) firstSkip = hSkip;
                        else secondSkip = hSkip;
                        warnings.add("Double chest half at " + hp.getX() + "," + hp.getY() + "," + hp.getZ() + " skipped: " + hSkip);
                        continue;
                    }
                    int size = Math.min(cbe.getContainerSize(), MAX_SLOTS_PER_VIEW);
                    totalSlots += size;
                    for (int s = 0; s < size; s++) {
                        try {
                            ItemStack st = cbe.getItem(s);
                            if (st != null && !st.isEmpty()) {
                                occupiedSlots++;
                                combinedSlots.add(snapshotSlotItem(st, offset + s));
                                accumulateItem(agg, st);
                            }
                        } catch (Throwable t) {
                            partial = true;
                            warnings.add("Failed reading chest slot " + (offset + s) + ": " + safeMsg(t));
                        }
                    }
                }

                doubleChestMeta = Json.obj();
                doubleChestMeta.addProperty("canonicalId", canonicalId);
                JsonArray halvesArr = Json.arr();
                halvesArr.add(posJson(first.getX(), first.getY(), first.getZ()));
                halvesArr.add(posJson(second.getX(), second.getY(), second.getZ()));
                doubleChestMeta.add("halves", halvesArr);
                doubleChestMeta.addProperty("partnerLoaded", partnerLoaded);
                doubleChestMeta.addProperty("partial", partial);
                if (firstSkip != null || secondSkip != null) {
                    addNullableStr(doubleChestMeta, "partnerSkippedReason",
                            pos.equals(first) ? secondSkip : firstSkip);
                }

                boolean bothSkipped = firstSkip != null && secondSkip != null;
                if (!bothSkipped) {
                    JsonObject view = Json.obj();
                    view.addProperty("source", "double_chest");
                    view.addProperty("relation", "primary");
                    view.addProperty("canonicalId", canonicalId);
                    view.add("sides", singleSideArray("unsided"));
                    view.addProperty("totalSlots", totalSlots);
                    view.addProperty("occupiedSlots", occupiedSlots);
                    view.addProperty("partial", partial);
                    view.add("items", mapValuesToArray(agg));
                    view.add("slots", combinedSlots);
                    itemViews.add(view);
                } else {
                    skipReason = firstSkip;
                }
            } else if (skipReason == null) {
                readItemCapabilities(level, pos, be, itemViews, warnings);
                readFluidCapabilities(level, pos, fluidViews, warnings);
                readEnergyCapabilities(level, pos, energyViews, warnings);
            } else {
                warnings.add("Skipped reading container contents: " + skipReason);
            }

            JsonArray caps = Json.arr();
            if (itemViews.size() > 0) caps.add("items");
            if (fluidViews.size() > 0) caps.add("fluids");
            if (energyViews.size() > 0) caps.add("energy");

            JsonObject machine = buildMachineDetails(level, state, be, skipReason, doubleChestMeta,
                    itemViews.size() > 0 || fluidViews.size() > 0 || energyViews.size() > 0);

            JsonObject out = Json.obj();
            out.addProperty("targetSource", targetSource);
            out.addProperty("targetFound", true);
            out.add("reason", JsonNull.INSTANCE);
            out.add("message", JsonNull.INSTANCE);
            out.addProperty("dimension", dimStr);
            out.add("position", posObj);
            addNullableStr(out, "face", face);
            out.addProperty("sameDimension", sameDimension);
            addNullableNum(out, "distance", distance);
            out.addProperty("loaded", true);
            out.addProperty("blockId", blockId);
            out.addProperty("blockName", blockName);
            out.addProperty("hasBlockEntity", be != null);
            out.addProperty("resampled", resampled);
            if (resampled) {
                addNullableStr(out, "previousBlockId", prevBlockId);
            }
            if (skipReason != null) {
                out.addProperty("skipped", true);
                out.addProperty("skipReason", skipReason);
            } else {
                out.addProperty("skipped", false);
            }
            out.add("capabilities", caps);
            out.add("itemViews", itemViews);
            out.add("fluidViews", fluidViews);
            out.add("energyViews", energyViews);
            out.add("machine", machine);
            StorageNetworkApi storageApi = StorageNetworkSupport.ae2Api();
            if (storageApi != null && storageApi.available()) {
                try {
                    JsonObject ae2Probe = storageApi.inspectBlock(level, pos);
                    if (ae2Probe != null) {
                        out.add("ae2", ae2Probe);
                    }
                } catch (Throwable t) {
                    warnings.add("AE2 block probe failed: " + safeMsg(t));
                }
            }
            if (!warnings.isEmpty()) {
                JsonArray warnArr = Json.arr();
                for (String w : warnings) warnArr.add(w);
                out.add("warnings", warnArr);
            }
            return out;
        }, 10000);
    }

    static String checkContainerSafety(ServerLevel level, BlockEntity be) {
        try {
            if (be instanceof RandomizableContainer rc && rc.getLootTable() != null) {
                return "ungenerated_loot_table";
            }
        } catch (Throwable t) {
            return "unreadable_container: " + t.getClass().getSimpleName();
        }
        if (be instanceof BaseContainerBlockEntity) {
            try {
                CompoundTag nbt = be.saveWithoutMetadata(level.registryAccess());
                if ((nbt.contains("Lock", Tag.TAG_STRING) && !nbt.getString("Lock").isEmpty())
                        || (nbt.contains("Lock", Tag.TAG_COMPOUND) && !nbt.getCompound("Lock").isEmpty())) {
                    return "locked_container";
                }
            } catch (Throwable t) {
                return "unreadable_lock_state: " + t.getClass().getSimpleName();
            }
        }
        return null;
    }

    static void readItemCapabilities(
            ServerLevel level,
            BlockPos pos,
            BlockEntity be,
            JsonArray outViews,
            List<String> warnings
    ) {
        IdentityHashMap<IItemHandler, JsonObject> seenByHandler = new IdentityHashMap<>();
        Map<ContainerSlotKey, JsonObject> seenByBacking = new HashMap<>();
        boolean hasUnverifiedDistinct = false;

        for (Direction side : SIDES) {
            String sideName = side == null ? "unsided" : side.getName();
            IItemHandler handler;
            try {
                handler = level.getCapability(Capabilities.ItemHandler.BLOCK, pos, side);
            } catch (Throwable t) {
                warnings.add("ItemHandler capability threw on " + sideName + ": " + safeMsg(t));
                continue;
            }
            if (handler == null) continue;

            ContainerSlotKey backingKey = extractContainerSlotKey(handler);
            JsonObject existing = seenByHandler.get(handler);
            if (existing == null && backingKey != null) {
                existing = seenByBacking.get(backingKey);
            }
            if (existing != null) {
                appendUnique(existing.getAsJsonArray("sides"), sideName);
                // R2b: Preserve unverified_distinct when reusing a non-primary handler across sides.
                if ("primary".equals(Json.str(existing, "relation", null))) {
                    existing.addProperty("relation", "deduplicated");
                }
                seenByHandler.put(handler, existing);
                if (backingKey != null) {
                    seenByBacking.putIfAbsent(backingKey, existing);
                }
                continue;
            }

            try {
                int rawSlots = handler.getSlots();
                int count = Math.min(Math.max(0, rawSlots), MAX_SLOTS_PER_VIEW);
                boolean truncated = rawSlots > MAX_SLOTS_PER_VIEW;
                JsonArray slotsArr = Json.arr();
                Map<String, JsonObject> agg = new LinkedHashMap<>();
                int occupied = 0;

                for (int i = 0; i < count; i++) {
                    ItemStack st = handler.getStackInSlot(i);
                    if (st != null && !st.isEmpty()) {
                        occupied++;
                        JsonObject slotObj = snapshotSlotItem(st, i);
                        slotsArr.add(slotObj);
                        accumulateItem(agg, st);
                    }
                }

                String relation = outViews.size() == 0 ? "primary" : "unverified_distinct";
                if ("unverified_distinct".equals(relation)) {
                    hasUnverifiedDistinct = true;
                }

                JsonObject view = Json.obj();
                view.addProperty("source", "item_handler");
                view.addProperty("relation", relation);
                view.add("sides", singleSideArray(sideName));
                view.addProperty("totalSlots", rawSlots);
                view.addProperty("occupiedSlots", occupied);
                if (truncated) {
                    view.addProperty("truncated", true);
                }
                view.add("items", mapValuesToArray(agg));
                view.add("slots", slotsArr);
                outViews.add(view);
                seenByHandler.put(handler, view);
                if (backingKey != null) {
                    seenByBacking.put(backingKey, view);
                }
            } catch (Throwable t) {
                warnings.add("Failed reading ItemHandler on " + sideName + ": " + safeMsg(t));
            }
        }

        if (hasUnverifiedDistinct) {
            warnings.add("Multiple distinct item capability views were detected across sides; their backing relationship is unverified, so totals across views are not merged.");
        }

        if (outViews.size() == 0 && be instanceof Container container) {
            try {
                int rawSlots = container.getContainerSize();
                int count = Math.min(Math.max(0, rawSlots), MAX_SLOTS_PER_VIEW);
                JsonArray slotsArr = Json.arr();
                Map<String, JsonObject> agg = new LinkedHashMap<>();
                int occupied = 0;
                for (int i = 0; i < count; i++) {
                    ItemStack st = container.getItem(i);
                    if (st != null && !st.isEmpty()) {
                        occupied++;
                        slotsArr.add(snapshotSlotItem(st, i));
                        accumulateItem(agg, st);
                    }
                }
                JsonObject view = Json.obj();
                view.addProperty("source", "vanilla_container");
                view.addProperty("relation", "primary");
                view.add("sides", singleSideArray("unsided"));
                view.addProperty("totalSlots", rawSlots);
                view.addProperty("occupiedSlots", occupied);
                if (rawSlots > MAX_SLOTS_PER_VIEW) {
                    view.addProperty("truncated", true);
                }
                view.add("items", mapValuesToArray(agg));
                view.add("slots", slotsArr);
                outViews.add(view);
            } catch (Throwable t) {
                warnings.add("Failed reading vanilla Container fallback: " + safeMsg(t));
            }
        }
    }

    static void readFluidCapabilities(
            ServerLevel level,
            BlockPos pos,
            JsonArray outViews,
            List<String> warnings
    ) {
        IdentityHashMap<IFluidHandler, JsonObject> seen = new IdentityHashMap<>();
        boolean hasUnverifiedDistinct = false;

        for (Direction side : SIDES) {
            String sideName = side == null ? "unsided" : side.getName();
            IFluidHandler handler;
            try {
                handler = level.getCapability(Capabilities.FluidHandler.BLOCK, pos, side);
            } catch (Throwable t) {
                warnings.add("FluidHandler capability threw on " + sideName + ": " + safeMsg(t));
                continue;
            }
            if (handler == null) continue;
            JsonObject existing = seen.get(handler);
            if (existing != null) {
                appendUnique(existing.getAsJsonArray("sides"), sideName);
                // R2b: Preserve unverified_distinct when reusing a non-primary handler across sides.
                if ("primary".equals(Json.str(existing, "relation", null))) {
                    existing.addProperty("relation", "deduplicated");
                }
                continue;
            }

            try {
                int rawTanks = handler.getTanks();
                int count = Math.min(Math.max(0, rawTanks), MAX_TANKS_PER_VIEW);
                JsonArray tanksArr = Json.arr();
                for (int i = 0; i < count; i++) {
                    FluidStack fs = handler.getFluidInTank(i);
                    int cap = handler.getTankCapacity(i);
                    JsonObject tank = Json.obj();
                    tank.addProperty("tank", i);
                    if (fs != null && !fs.isEmpty()) {
                        String fid = String.valueOf(BuiltInRegistries.FLUID.getKey(fs.getFluid()));
                        tank.addProperty("fluidId", fid);
                        tank.addProperty("amount", fs.getAmount());
                    } else {
                        tank.add("fluidId", JsonNull.INSTANCE);
                        tank.addProperty("amount", 0);
                    }
                    tank.addProperty("capacity", cap);
                    tanksArr.add(tank);
                }

                String relation = outViews.size() == 0 ? "primary" : "unverified_distinct";
                if ("unverified_distinct".equals(relation)) {
                    hasUnverifiedDistinct = true;
                }

                JsonObject view = Json.obj();
                view.addProperty("source", "fluid_handler");
                view.addProperty("relation", relation);
                view.add("sides", singleSideArray(sideName));
                view.add("tanks", tanksArr);
                outViews.add(view);
                seen.put(handler, view);
            } catch (Throwable t) {
                warnings.add("Failed reading FluidHandler on " + sideName + ": " + safeMsg(t));
            }
        }

        if (hasUnverifiedDistinct) {
            warnings.add("Multiple distinct fluid capability views were detected across sides; their backing relationship is unverified, so totals across views are not merged.");
        }
    }

    static void readEnergyCapabilities(
            ServerLevel level,
            BlockPos pos,
            JsonArray outViews,
            List<String> warnings
    ) {
        IdentityHashMap<IEnergyStorage, JsonObject> seen = new IdentityHashMap<>();
        boolean hasUnverifiedDistinct = false;

        for (Direction side : SIDES) {
            String sideName = side == null ? "unsided" : side.getName();
            IEnergyStorage storage;
            try {
                storage = level.getCapability(Capabilities.EnergyStorage.BLOCK, pos, side);
            } catch (Throwable t) {
                warnings.add("EnergyStorage capability threw on " + sideName + ": " + safeMsg(t));
                continue;
            }
            if (storage == null) continue;
            JsonObject existing = seen.get(storage);
            if (existing != null) {
                appendUnique(existing.getAsJsonArray("sides"), sideName);
                // R2b: Preserve unverified_distinct when reusing a non-primary handler across sides.
                if ("primary".equals(Json.str(existing, "relation", null))) {
                    existing.addProperty("relation", "deduplicated");
                }
                continue;
            }

            try {
                int stored = storage.getEnergyStored();
                int capacity = storage.getMaxEnergyStored();
                boolean canExtract = storage.canExtract();
                boolean canReceive = storage.canReceive();

                String relation = outViews.size() == 0 ? "primary" : "unverified_distinct";
                if ("unverified_distinct".equals(relation)) {
                    hasUnverifiedDistinct = true;
                }

                JsonObject view = Json.obj();
                view.addProperty("source", "energy_storage");
                view.addProperty("relation", relation);
                view.add("sides", singleSideArray(sideName));
                view.addProperty("stored", stored);
                view.addProperty("capacity", capacity);
                view.addProperty("canExtract", canExtract);
                view.addProperty("canReceive", canReceive);
                outViews.add(view);
                seen.put(storage, view);
            } catch (Throwable t) {
                warnings.add("Failed reading EnergyStorage on " + sideName + ": " + safeMsg(t));
            }
        }

        if (hasUnverifiedDistinct) {
            warnings.add("Multiple distinct energy capability views were detected across sides; their backing relationship is unverified, so totals across views are not merged.");
        }
    }

    private static JsonObject buildMachineDetails(
            ServerLevel level,
            BlockState state,
            BlockEntity be,
            String skipReason,
            JsonObject doubleChestMeta,
            boolean hasAnyCapability
    ) {
        JsonObject m = Json.obj();

        if (be instanceof dev.mineagent.bridge.pattern.PatternOutputterEntity outputter) {
            return outputter.status();
        }

        if (be instanceof AbstractFurnaceBlockEntity furnace) {
            String kind = be instanceof BlastFurnaceBlockEntity ? "blast_furnace"
                    : (be instanceof SmokerBlockEntity ? "smoker" : "furnace");
            m.addProperty("kind", kind);
            addNullableStr(m, "facing", state.hasProperty(AbstractFurnaceBlock.FACING)
                    ? state.getValue(AbstractFurnaceBlock.FACING).getName() : null);
            addNullableBool(m, "lit", state.hasProperty(AbstractFurnaceBlock.LIT)
                    ? state.getValue(AbstractFurnaceBlock.LIT) : null);

            if (skipReason == null) {
                ItemStack inStack = furnace.getItem(0);
                ItemStack fuelStack = furnace.getItem(1);
                ItemStack outStack = furnace.getItem(2);
                m.add("input", inStack.isEmpty() ? JsonNull.INSTANCE : snapshotSlotItem(inStack, 0));
                m.add("fuel", fuelStack.isEmpty() ? JsonNull.INSTANCE : snapshotSlotItem(fuelStack, 1));
                m.add("output", outStack.isEmpty() ? JsonNull.INSTANCE : snapshotSlotItem(outStack, 2));
                m.addProperty("outputFull", !outStack.isEmpty() && outStack.getCount() >= outStack.getMaxStackSize());
            } else {
                m.add("input", JsonNull.INSTANCE);
                m.add("fuel", JsonNull.INSTANCE);
                m.add("output", JsonNull.INSTANCE);
                m.add("outputFull", JsonNull.INSTANCE);
            }

            Integer burnRem = null;
            Integer burnTotal = null;
            Integer cookProg = null;
            Integer cookTotal = null;
            if (FURNACE_DATA_FIELD != null) {
                try {
                    ContainerData data = (ContainerData) FURNACE_DATA_FIELD.get(furnace);
                    if (data != null && data.getCount() >= 4) {
                        burnRem = data.get(0);
                        burnTotal = data.get(1);
                        cookProg = data.get(2);
                        cookTotal = data.get(3);
                    }
                } catch (Throwable ignored) {
                    // fall back to NBT below
                }
            }
            if (burnRem == null || cookProg == null || cookTotal == null) {
                try {
                    CompoundTag nbt = furnace.saveWithoutMetadata(level.registryAccess());
                    if (burnRem == null && nbt.contains("BurnTime", Tag.TAG_ANY_NUMERIC)) {
                        burnRem = nbt.getInt("BurnTime");
                    }
                    if (cookProg == null && nbt.contains("CookTime", Tag.TAG_ANY_NUMERIC)) {
                        cookProg = nbt.getInt("CookTime");
                    }
                    if (cookTotal == null && nbt.contains("CookTimeTotal", Tag.TAG_ANY_NUMERIC)) {
                        cookTotal = nbt.getInt("CookTimeTotal");
                    }
                } catch (Throwable ignored) {
                    // keep missing fields null (unknown)
                }
            }
            addNullableInt(m, "burnTimeRemaining", burnRem);
            addNullableInt(m, "burnTimeTotal", burnTotal);
            addNullableInt(m, "cookProgress", cookProg);
            addNullableInt(m, "cookTimeTotal", cookTotal);
            return m;
        }

        if (state.getBlock() instanceof ChestBlock) {
            boolean isDouble = doubleChestMeta != null;
            m.addProperty("kind", isDouble ? "double_chest" : "chest");
            addNullableStr(m, "facing", state.hasProperty(ChestBlock.FACING)
                    ? state.getValue(ChestBlock.FACING).getName() : null);
            addNullableStr(m, "chestType", state.hasProperty(ChestBlock.TYPE)
                    ? state.getValue(ChestBlock.TYPE).getSerializedName() : null);
            if (isDouble) {
                m.add("doubleChest", doubleChestMeta);
            }
            return m;
        }

        if (be instanceof BarrelBlockEntity || state.getBlock() instanceof BarrelBlock) {
            m.addProperty("kind", "barrel");
            addNullableStr(m, "facing", state.hasProperty(BarrelBlock.FACING)
                    ? state.getValue(BarrelBlock.FACING).getName() : null);
            addNullableBool(m, "open", state.hasProperty(BarrelBlock.OPEN)
                    ? state.getValue(BarrelBlock.OPEN) : null);
            return m;
        }

        if (be instanceof ShulkerBoxBlockEntity || state.getBlock() instanceof ShulkerBoxBlock) {
            m.addProperty("kind", "shulker_box");
            addNullableStr(m, "facing", state.hasProperty(ShulkerBoxBlock.FACING)
                    ? state.getValue(ShulkerBoxBlock.FACING).getName() : null);
            return m;
        }

        if (be instanceof HopperBlockEntity || state.getBlock() instanceof HopperBlock) {
            m.addProperty("kind", "hopper");
            addNullableStr(m, "facing", state.hasProperty(HopperBlock.FACING)
                    ? state.getValue(HopperBlock.FACING).getName() : null);
            Boolean enabled = state.hasProperty(HopperBlock.ENABLED)
                    ? state.getValue(HopperBlock.ENABLED) : null;
            addNullableBool(m, "enabled", enabled);
            addNullableBool(m, "redstoneLocked", enabled == null ? null : !enabled);
            Integer cooldown = null;
            if (be instanceof HopperBlockEntity) {
                try {
                    CompoundTag nbt = be.saveWithoutMetadata(level.registryAccess());
                    if (nbt.contains("TransferCooldown", Tag.TAG_ANY_NUMERIC)) {
                        cooldown = nbt.getInt("TransferCooldown");
                    }
                } catch (Throwable ignored) {
                    cooldown = null;
                }
            }
            addNullableInt(m, "transferCooldown", cooldown);
            return m;
        }

        // Check Dropper BEFORE Dispenser because DropperBlockEntity extends DispenserBlockEntity.
        if (be instanceof DropperBlockEntity || state.getBlock() instanceof DropperBlock) {
            m.addProperty("kind", "dropper");
            addNullableStr(m, "facing", state.hasProperty(DispenserBlock.FACING)
                    ? state.getValue(DispenserBlock.FACING).getName() : null);
            addNullableBool(m, "triggered", state.hasProperty(DispenserBlock.TRIGGERED)
                    ? state.getValue(DispenserBlock.TRIGGERED) : null);
            return m;
        }

        if (be instanceof DispenserBlockEntity || state.getBlock() instanceof DispenserBlock) {
            m.addProperty("kind", "dispenser");
            addNullableStr(m, "facing", state.hasProperty(DispenserBlock.FACING)
                    ? state.getValue(DispenserBlock.FACING).getName() : null);
            addNullableBool(m, "triggered", state.hasProperty(DispenserBlock.TRIGGERED)
                    ? state.getValue(DispenserBlock.TRIGGERED) : null);
            return m;
        }

        if (state.getBlock() instanceof LeverBlock) {
            m.addProperty("kind", "lever");
            addNullableBool(m, "powered", state.hasProperty(LeverBlock.POWERED)
                    ? state.getValue(LeverBlock.POWERED) : null);
            addNullableStr(m, "facing", state.hasProperty(LeverBlock.FACING)
                    ? state.getValue(LeverBlock.FACING).getName() : null);
            addNullableStr(m, "attachFace", state.hasProperty(LeverBlock.FACE)
                    ? state.getValue(LeverBlock.FACE).getSerializedName() : null);
            return m;
        }

        if (hasAnyCapability || be instanceof Container) {
            m.addProperty("kind", "generic_container");
            JsonArray notes = Json.arr();
            notes.add("Generic capability snapshot; only capability-exposed slots, tanks, and energy buffers are shown.");
            m.add("notes", notes);
            return m;
        }

        m.addProperty("kind", "generic_block");
        return m;
    }

    static JsonObject snapshotSlotItem(ItemStack stack, int slotIndex) {
        JsonObject o = Json.obj();
        String itemId = String.valueOf(BuiltInRegistries.ITEM.getKey(stack.getItem()));
        o.addProperty("slot", slotIndex);
        o.addProperty("itemId", itemId);
        o.addProperty("count", stack.getCount());
        String name = stack.getHoverName().getString();
        if (!name.isEmpty() && !name.equals(itemId)) {
            o.addProperty("displayName", name);
        }
        String compKey = componentsKey(stack);
        if (compKey != null) {
            o.addProperty("componentsKey", compKey);
        }
        return o;
    }

    static void accumulateItem(Map<String, JsonObject> agg, ItemStack stack) {
        String itemId = String.valueOf(BuiltInRegistries.ITEM.getKey(stack.getItem()));
        String compKey = componentsKey(stack);
        String key = compKey == null ? itemId : itemId + "#" + compKey;
        JsonObject existing = agg.get(key);
        if (existing != null) {
            existing.addProperty("count", existing.get("count").getAsInt() + stack.getCount());
            return;
        }
        JsonObject o = Json.obj();
        o.addProperty("itemId", itemId);
        o.addProperty("count", stack.getCount());
        String name = stack.getHoverName().getString();
        if (!name.isEmpty() && !name.equals(itemId)) {
            o.addProperty("displayName", name);
        }
        if (compKey != null) {
            o.addProperty("componentsKey", compKey);
        }
        agg.put(key, o);
    }

    public static String componentsKey(ItemStack stack) {
        var patch = stack.getComponentsPatch();
        if (patch == null || patch.isEmpty()) return null;
        try {
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            byte[] hash = md.digest(patch.toString().getBytes(StandardCharsets.UTF_8));
            StringBuilder sb = new StringBuilder(12);
            for (int i = 0; i < 6; i++) {
                sb.append(Character.forDigit((hash[i] >> 4) & 0xF, 16))
                        .append(Character.forDigit(hash[i] & 0xF, 16));
            }
            return sb.toString();
        } catch (Exception e) {
            return Integer.toHexString(patch.toString().hashCode());
        }
    }

    private static JsonObject missResult(String targetSource, String reason, String message) {
        JsonObject out = baseResult(targetSource, false, reason, message);
        out.add("dimension", JsonNull.INSTANCE);
        out.add("position", JsonNull.INSTANCE);
        out.add("face", JsonNull.INSTANCE);
        out.addProperty("sameDimension", false);
        out.add("distance", JsonNull.INSTANCE);
        out.addProperty("loaded", false);
        return out;
    }

    private static JsonObject baseResult(String targetSource, boolean found, String reason, String message) {
        JsonObject out = Json.obj();
        out.addProperty("targetSource", targetSource);
        out.addProperty("targetFound", found);
        addNullableStr(out, "reason", reason);
        addNullableStr(out, "message", message);
        out.add("blockId", JsonNull.INSTANCE);
        out.add("capabilities", Json.arr());
        out.add("itemViews", Json.arr());
        out.add("fluidViews", Json.arr());
        out.add("energyViews", Json.arr());
        out.add("machine", JsonNull.INSTANCE);
        return out;
    }

    static JsonObject posJson(int x, int y, int z) {
        JsonObject p = Json.obj();
        p.addProperty("x", x);
        p.addProperty("y", y);
        p.addProperty("z", z);
        return p;
    }

    static int comparePos(BlockPos a, BlockPos b) {
        int cx = Integer.compare(a.getX(), b.getX());
        if (cx != 0) return cx;
        int cy = Integer.compare(a.getY(), b.getY());
        if (cy != 0) return cy;
        return Integer.compare(a.getZ(), b.getZ());
    }

    private static JsonArray singleSideArray(String side) {
        JsonArray arr = Json.arr();
        arr.add(side);
        return arr;
    }

    private static void appendUnique(JsonArray arr, String value) {
        for (int i = 0; i < arr.size(); i++) {
            if (value.equals(arr.get(i).getAsString())) return;
        }
        arr.add(value);
    }

    private static JsonArray mapValuesToArray(Map<String, JsonObject> map) {
        JsonArray arr = Json.arr();
        for (JsonObject v : map.values()) arr.add(v);
        return arr;
    }

    private static void addNullableStr(JsonObject o, String key, String value) {
        if (value == null) o.add(key, JsonNull.INSTANCE);
        else o.addProperty(key, value);
    }

    private static void addNullableInt(JsonObject o, String key, Integer value) {
        if (value == null) o.add(key, JsonNull.INSTANCE);
        else o.addProperty(key, value);
    }

    private static void addNullableBool(JsonObject o, String key, Boolean value) {
        if (value == null) o.add(key, JsonNull.INSTANCE);
        else o.addProperty(key, value);
    }

    private static void addNullableNum(JsonObject o, String key, Double value) {
        if (value == null) o.add(key, JsonNull.INSTANCE);
        else o.addProperty(key, value);
    }

    private static String safeMsg(Throwable t) {
        String msg = t.getMessage();
        return msg == null ? t.getClass().getSimpleName() : msg;
    }
}
