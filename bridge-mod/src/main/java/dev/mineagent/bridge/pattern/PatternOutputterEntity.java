package dev.mineagent.bridge.pattern;

import com.google.gson.JsonObject;
import dev.mineagent.bridge.StorageNetworkSupport;
import java.util.ArrayList;
import java.util.List;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.UUID;
import net.minecraft.core.BlockPos;
import net.minecraft.core.HolderLookup;
import net.minecraft.nbt.CompoundTag;
import net.minecraft.nbt.ListTag;
import net.minecraft.nbt.Tag;
import net.minecraft.network.chat.Component;
import net.minecraft.server.level.ServerLevel;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.world.Containers;
import net.minecraft.world.MenuProvider;
import net.minecraft.world.entity.player.Inventory;
import net.minecraft.world.entity.player.Player;
import net.minecraft.world.inventory.ContainerData;
import net.minecraft.world.item.ItemStack;
import net.minecraft.world.level.block.entity.BlockEntity;
import net.minecraft.world.level.block.state.BlockState;
import net.neoforged.neoforge.items.IItemHandler;
import net.neoforged.neoforge.items.ItemStackHandler;

public final class PatternOutputterEntity extends BlockEntity implements MenuProvider {
    static final int SLOT_COUNT = 10;
    static final int DATA_COUNT = 3;
    static final int STOP_BUTTON = 0;
    private static final int RETAINED_RECEIPTS = 128;
    private UUID instanceId = UUID.randomUUID();
    private final List<ItemStack> emitted = new ArrayList<>();
    private final Map<UUID, JsonObject> receipts = new LinkedHashMap<>();
    private Batch batch;
    private Status status = Status.IDLE;

    private enum Status {
        IDLE, WORKING, NO_BLANKS, OUTPUT_FULL, NETWORK_UNAVAILABLE, PRIVATE_WORLD_REQUIRED,
        PREVIEW_REQUIRED, FINISHED, STOPPED;

        boolean running() {
            return this == WORKING || this == NO_BLANKS || this == OUTPUT_FULL
                    || this == NETWORK_UNAVAILABLE || this == PRIVATE_WORLD_REQUIRED;
        }
    }

    private static final class Batch {
        final UUID id;
        final UUID player;
        final String networkId;
        final List<PatternPlan.Step> steps;
        int next;
        int produced;
        int alreadyAvailable;

        Batch(UUID id, UUID player, String networkId, List<PatternPlan.Step> steps) {
            this.id = id;
            this.player = player;
            this.networkId = networkId;
            this.steps = List.copyOf(steps);
        }
    }
    private final ItemStackHandler inventory = new ItemStackHandler(SLOT_COUNT) {
        @Override
        public boolean isItemValid(int slot, ItemStack stack) {
            return slot == 0 && PatternOutputter.isBlank(stack);
        }

        @Override
        protected void onContentsChanged(int slot) {
            setChanged();
        }
    };
    private final IItemHandler automation = new IItemHandler() {
        @Override public int getSlots() { return inventory.getSlots(); }
        @Override public ItemStack getStackInSlot(int slot) { return inventory.getStackInSlot(slot); }
        @Override public int getSlotLimit(int slot) { return inventory.getSlotLimit(slot); }
        @Override public boolean isItemValid(int slot, ItemStack stack) {
            return !isRemoved() && inventory.isItemValid(slot, stack);
        }
        @Override public ItemStack insertItem(int slot, ItemStack stack, boolean simulate) {
            return isItemValid(slot, stack) ? inventory.insertItem(slot, stack, simulate) : stack;
        }
        @Override public ItemStack extractItem(int slot, int amount, boolean simulate) {
            return slot > 0 && !isRemoved() ? inventory.extractItem(slot, amount, simulate) : ItemStack.EMPTY;
        }
    };

    public PatternOutputterEntity(BlockPos pos, BlockState state) {
        super(PatternOutputter.ENTITY.get(), pos, state);
    }

    IItemHandler automation() { return automation; }
    public UUID instanceId() { return instanceId; }
    public int blankCount() { return inventory.getStackInSlot(0).getCount(); }
    public boolean busy() { return status.running(); }

    public JsonObject receipt(UUID id, UUID player) {
        if (batch != null && batch.id.equals(id)) {
            if (!batch.player.equals(player)) throw new IllegalArgumentException("batch belongs to another player");
            return batchStatus();
        }
        JsonObject receipt = receipts.get(id);
        return receipt != null && player.toString().equals(receipt.get("playerId").getAsString())
                ? receipt.deepCopy() : null;
    }

    public boolean wasEmitted(ItemStack pattern, PatternPlan.Backend backend) {
        return emitted.stream().anyMatch(previous -> backend.samePattern(previous, pattern, level));
    }

    public boolean hasOutput(ItemStack pattern, PatternPlan.Backend backend) {
        for (int slot = 1; slot < SLOT_COUNT; slot++) {
            if (backend.samePattern(inventory.getStackInSlot(slot), pattern, level)) return true;
        }
        return false;
    }

    public JsonObject start(UUID id, ServerPlayer player, String networkId, List<PatternPlan.Step> steps) {
        if (busy()) throw new IllegalStateException("the outputter already has an active batch");
        if (batch != null) {
            receipts.put(batch.id, batchStatus());
            while (receipts.size() > RETAINED_RECEIPTS) receipts.remove(receipts.keySet().iterator().next());
        }
        batch = new Batch(id, player.getUUID(), networkId, steps);
        setStatus(steps.isEmpty() ? Status.FINISHED : Status.WORKING);
        setChanged();
        return batchStatus();
    }

    public boolean stop(UUID player) {
        if (!busy() || batch == null || !batch.player.equals(player)) return false;
        setStatus(Status.STOPPED);
        return true;
    }

    private void setStatus(Status next) {
        if (status != next) {
            status = next;
            setChanged();
        }
    }

    static void tick(ServerLevel level, PatternOutputterEntity machine) {
        if (!machine.busy() || level.getGameTime() % 10 != 0) return;
        machine.advance(level);
    }

    private void advance(ServerLevel level) {
        var server = level.getServer();
        ServerPlayer player = server.getPlayerList().getPlayer(batch.player);
        if (!server.isSingleplayer() || server.isPublished() || server.getPlayerCount() != 1
                || player == null || player.isSpectator()) {
            setStatus(Status.PRIVATE_WORLD_REQUIRED);
            return;
        }
        if (!(StorageNetworkSupport.ae2Api() instanceof PatternPlan.Backend backend)) {
            setStatus(Status.NETWORK_UNAVAILABLE);
            return;
        }
        PatternPlan.Step step = batch.steps.get(batch.next);
        PatternPlan.Check check;
        try {
            check = backend.check(player, batch.networkId, step);
        } catch (RuntimeException error) {
            dev.mineagent.bridge.MineAgentBridge.LOG.warn("Pattern batch {} needs a new preview", batch.id, error);
            setStatus(Status.PREVIEW_REQUIRED);
            return;
        }
        if (check == PatternPlan.Check.NETWORK_UNAVAILABLE) {
            setStatus(Status.NETWORK_UNAVAILABLE);
            return;
        }
        if (check == PatternPlan.Check.RECIPE_CHANGED) {
            setStatus(Status.PREVIEW_REQUIRED);
            return;
        }
        if (check == PatternPlan.Check.ALREADY_AVAILABLE || hasOutput(step.pattern(), backend)) {
            batch.alreadyAvailable++;
        } else {
            if (!PatternOutputter.isBlank(inventory.getStackInSlot(0))) {
                setStatus(Status.NO_BLANKS);
                return;
            }
            int availableSlot = -1;
            for (int slot = 1; slot < SLOT_COUNT; slot++) {
                if (inventory.getStackInSlot(slot).isEmpty()) {
                    availableSlot = slot;
                    break;
                }
            }
            if (availableSlot < 0) {
                setStatus(Status.OUTPUT_FULL);
                return;
            }
            ItemStack output = step.pattern().copy();
            ItemStack remainingBlanks = inventory.getStackInSlot(0).copyWithCount(blankCount() - 1);
            boolean newHistory = !wasEmitted(output, backend);
            inventory.setStackInSlot(availableSlot, output);
            inventory.setStackInSlot(0, remainingBlanks);
            if (newHistory) emitted.add(output.copy());
            batch.produced++;
        }
        batch.next++;
        setChanged();
        setStatus(batch.next == batch.steps.size() ? Status.FINISHED : Status.WORKING);
    }

    public JsonObject status() {
        JsonObject result = new JsonObject();
        result.addProperty("kind", PatternOutputter.ID);
        result.addProperty("instanceId", instanceId.toString());
        result.addProperty("blankPatterns", blankCount());
        result.addProperty("status", status.name().toLowerCase(java.util.Locale.ROOT));
        int occupiedOutputSlots = 0;
        for (int slot = 1; slot < SLOT_COUNT; slot++) {
            if (!inventory.getStackInSlot(slot).isEmpty()) occupiedOutputSlots++;
        }
        result.addProperty("occupiedOutputSlots", occupiedOutputSlots);
        if (batch != null) result.add("batch", batchStatus());
        return result;
    }

    private JsonObject batchStatus() {
        JsonObject result = new JsonObject();
        result.addProperty("batchId", batch.id.toString());
        result.addProperty("playerId", batch.player.toString());
        result.addProperty("networkId", batch.networkId);
        result.addProperty("status", status.name().toLowerCase(java.util.Locale.ROOT));
        result.addProperty("processed", batch.next);
        result.addProperty("total", batch.steps.size());
        result.addProperty("emitted", batch.produced);
        result.addProperty("alreadyAvailable", batch.alreadyAvailable);
        return result;
    }

    void dropInventory() {
        if (busy()) setStatus(Status.STOPPED);
        for (int slot = 0; slot < SLOT_COUNT; slot++) {
            ItemStack stack = inventory.getStackInSlot(slot);
            inventory.setStackInSlot(slot, ItemStack.EMPTY);
            if (!stack.isEmpty()) {
                Containers.dropItemStack(level, worldPosition.getX(), worldPosition.getY(), worldPosition.getZ(), stack);
            }
        }
    }

    @Override
    protected void saveAdditional(CompoundTag tag, HolderLookup.Provider registries) {
        super.saveAdditional(tag, registries);
        tag.putUUID("Instance", instanceId);
        tag.put("Inventory", inventory.serializeNBT(registries));
        ListTag history = new ListTag();
        for (ItemStack stack : emitted) history.add(stack.save(registries));
        tag.put("Emitted", history);
        CompoundTag savedReceipts = new CompoundTag();
        receipts.forEach((id, receipt) -> savedReceipts.putString(id.toString(), receipt.toString()));
        tag.put("Receipts", savedReceipts);
        if (batch == null) return;
        CompoundTag saved = new CompoundTag();
        saved.putUUID("Id", batch.id);
        saved.putUUID("Player", batch.player);
        saved.putString("Network", batch.networkId);
        saved.putString("Status", status.name());
        saved.putInt("Next", batch.next);
        saved.putInt("Produced", batch.produced);
        saved.putInt("Available", batch.alreadyAvailable);
        ListTag steps = new ListTag();
        for (PatternPlan.Step step : batch.steps) steps.add(step.save(registries));
        saved.put("Steps", steps);
        tag.put("Batch", saved);
    }

    @Override
    protected void loadAdditional(CompoundTag tag, HolderLookup.Provider registries) {
        super.loadAdditional(tag, registries);
        if (tag.hasUUID("Instance")) instanceId = tag.getUUID("Instance");
        if (tag.contains("Inventory")) inventory.deserializeNBT(registries, tag.getCompound("Inventory"));
        emitted.clear();
        for (Tag element : tag.getList("Emitted", Tag.TAG_COMPOUND)) {
            ItemStack stack = ItemStack.parseOptional(registries, (CompoundTag) element);
            if (!stack.isEmpty()) emitted.add(stack);
        }
        receipts.clear();
        CompoundTag savedReceipts = tag.getCompound("Receipts");
        for (String id : savedReceipts.getAllKeys()) {
            receipts.put(UUID.fromString(id),
                    com.google.gson.JsonParser.parseString(savedReceipts.getString(id)).getAsJsonObject());
        }
        batch = null;
        status = Status.IDLE;
        if (!tag.contains("Batch", Tag.TAG_COMPOUND)) return;
        CompoundTag saved = tag.getCompound("Batch");
        List<PatternPlan.Step> steps = new ArrayList<>();
        for (Tag element : saved.getList("Steps", Tag.TAG_COMPOUND)) {
            steps.add(PatternPlan.Step.load((CompoundTag) element, registries));
        }
        batch = new Batch(saved.getUUID("Id"), saved.getUUID("Player"), saved.getString("Network"), steps);
        batch.next = Math.clamp(saved.getInt("Next"), 0, steps.size());
        batch.produced = saved.getInt("Produced");
        batch.alreadyAvailable = saved.getInt("Available");
        status = Status.valueOf(saved.getString("Status"));
        if (status.running() && batch.next == steps.size()) status = Status.PREVIEW_REQUIRED;
    }

    @Override
    public Component getDisplayName() {
        return Component.translatable("block.mineagent.pattern_outputter");
    }

    @Override
    public PatternOutputterMenu createMenu(int id, Inventory playerInventory, Player player) {
        return new PatternOutputterMenu(id, playerInventory, inventory, this, new ContainerData() {
            @Override public int get(int index) {
                return switch (index) {
                    case 0 -> status.ordinal();
                    case 1 -> batch == null ? 0 : batch.next;
                    case 2 -> batch == null ? 0 : batch.steps.size();
                    default -> 0;
                };
            }
            @Override public void set(int index, int value) {}
            @Override public int getCount() { return DATA_COUNT; }
        });
    }
}
