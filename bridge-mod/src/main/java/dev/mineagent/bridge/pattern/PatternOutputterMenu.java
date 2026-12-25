package dev.mineagent.bridge.pattern;

import net.minecraft.world.entity.player.Inventory;
import net.minecraft.world.entity.player.Player;
import net.minecraft.world.inventory.AbstractContainerMenu;
import net.minecraft.world.inventory.ContainerData;
import net.minecraft.world.inventory.SimpleContainerData;
import net.minecraft.world.inventory.Slot;
import net.minecraft.world.item.ItemStack;
import net.neoforged.neoforge.items.IItemHandler;
import net.neoforged.neoforge.items.ItemStackHandler;
import net.neoforged.neoforge.items.SlotItemHandler;

public final class PatternOutputterMenu extends AbstractContainerMenu {
    private final PatternOutputterEntity entity;
    private final ContainerData progress;

    PatternOutputterMenu(int id, Inventory playerInventory) {
        this(id, playerInventory, new ItemStackHandler(PatternOutputterEntity.SLOT_COUNT), null,
                new SimpleContainerData(PatternOutputterEntity.DATA_COUNT));
    }

    PatternOutputterMenu(int id, Inventory playerInventory, IItemHandler inventory,
                         PatternOutputterEntity entity, ContainerData progress) {
        super(PatternOutputter.MENU.get(), id);
        this.entity = entity;
        this.progress = progress;
        addDataSlots(progress);
        addSlot(new SlotItemHandler(inventory, 0, 17, 32) {
            @Override public boolean mayPlace(ItemStack stack) { return PatternOutputter.isBlank(stack); }
        });
        for (int slot = 0; slot < 9; slot++) {
            addSlot(new SlotItemHandler(inventory, slot + 1, 77 + slot % 3 * 18, 23 + slot / 3 * 18) {
                @Override public boolean mayPlace(ItemStack stack) { return false; }
            });
        }
        for (int row = 0; row < 3; row++) {
            for (int col = 0; col < 9; col++) {
                addSlot(new Slot(playerInventory, 9 + row * 9 + col, 8 + col * 18, 108 + row * 18));
            }
        }
        for (int col = 0; col < 9; col++) addSlot(new Slot(playerInventory, col, 8 + col * 18, 166));
    }

    public int status() { return progress.get(0); }
    public int completed() { return progress.get(1); }
    public int total() { return progress.get(2); }

    @Override
    public boolean stillValid(Player player) {
        return entity == null || (!entity.isRemoved() && entity.getLevel() == player.level()
                && player.level().getBlockEntity(entity.getBlockPos()) == entity
                && player.distanceToSqr(entity.getBlockPos().getCenter()) <= 64);
    }

    @Override
    public boolean clickMenuButton(Player player, int button) {
        return button == PatternOutputterEntity.STOP_BUTTON && entity != null
                && stillValid(player) && entity.stop(player.getUUID());
    }

    @Override
    public ItemStack quickMoveStack(Player player, int index) {
        Slot slot = slots.get(index);
        if (!slot.hasItem() || !slot.mayPickup(player)) return ItemStack.EMPTY;
        ItemStack stack = slot.getItem();
        ItemStack original = stack.copy();
        boolean moved = index < PatternOutputterEntity.SLOT_COUNT
                ? moveItemStackTo(stack, PatternOutputterEntity.SLOT_COUNT, slots.size(), true)
                : moveItemStackTo(stack, 0, 1, false);
        if (!moved) return ItemStack.EMPTY;
        if (stack.isEmpty()) slot.setByPlayer(ItemStack.EMPTY);
        else slot.setChanged();
        slot.onTake(player, stack);
        return original;
    }
}
