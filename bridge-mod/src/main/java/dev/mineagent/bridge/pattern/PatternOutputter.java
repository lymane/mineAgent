package dev.mineagent.bridge.pattern;

import com.mojang.serialization.MapCodec;
import dev.mineagent.bridge.MineAgentBridge;
import net.minecraft.core.BlockPos;
import net.minecraft.core.registries.BuiltInRegistries;
import net.minecraft.core.registries.Registries;
import net.minecraft.resources.ResourceLocation;
import net.minecraft.server.level.ServerLevel;
import net.minecraft.world.InteractionResult;
import net.minecraft.world.entity.player.Player;
import net.minecraft.world.flag.FeatureFlags;
import net.minecraft.world.inventory.MenuType;
import net.minecraft.world.item.BlockItem;
import net.minecraft.world.item.Item;
import net.minecraft.world.item.ItemStack;
import net.minecraft.world.level.Level;
import net.minecraft.world.level.block.BaseEntityBlock;
import net.minecraft.world.level.block.Block;
import net.minecraft.world.level.block.RenderShape;
import net.minecraft.world.level.block.entity.BlockEntity;
import net.minecraft.world.level.block.entity.BlockEntityTicker;
import net.minecraft.world.level.block.entity.BlockEntityType;
import net.minecraft.world.level.block.state.BlockState;
import net.minecraft.world.phys.BlockHitResult;
import net.neoforged.bus.api.IEventBus;
import net.neoforged.neoforge.capabilities.Capabilities;
import net.neoforged.neoforge.capabilities.RegisterCapabilitiesEvent;
import net.neoforged.neoforge.registries.DeferredHolder;
import net.neoforged.neoforge.registries.DeferredRegister;

public final class PatternOutputter extends BaseEntityBlock {
    public static final String ID = "pattern_outputter";
    private static final ResourceLocation BLANK_PATTERN = ResourceLocation.fromNamespaceAndPath("ae2", "blank_pattern");
    private static final MapCodec<PatternOutputter> CODEC = simpleCodec(PatternOutputter::new);
    private static final DeferredRegister.Blocks BLOCKS = DeferredRegister.createBlocks(MineAgentBridge.MOD_ID);
    private static final DeferredRegister.Items ITEMS = DeferredRegister.createItems(MineAgentBridge.MOD_ID);
    private static final DeferredRegister<BlockEntityType<?>> ENTITIES =
            DeferredRegister.create(Registries.BLOCK_ENTITY_TYPE, MineAgentBridge.MOD_ID);
    private static final DeferredRegister<MenuType<?>> MENUS =
            DeferredRegister.create(Registries.MENU, MineAgentBridge.MOD_ID);
    public static final DeferredHolder<Block, PatternOutputter> BLOCK =
            BLOCKS.register(ID, () -> new PatternOutputter(Properties.of().strength(2.5f)));
    static final DeferredHolder<BlockEntityType<?>, BlockEntityType<PatternOutputterEntity>> ENTITY =
            ENTITIES.register(ID, () -> BlockEntityType.Builder.of(PatternOutputterEntity::new, BLOCK.get()).build(null));
    public static final DeferredHolder<MenuType<?>, MenuType<PatternOutputterMenu>> MENU =
            MENUS.register(ID, () -> new MenuType<>(PatternOutputterMenu::new, FeatureFlags.DEFAULT_FLAGS));

    private PatternOutputter(Properties properties) {
        super(properties);
    }

    public static void register(IEventBus bus) {
        ITEMS.register(ID, () -> new BlockItem(BLOCK.get(), new Item.Properties()));
        BLOCKS.register(bus);
        ITEMS.register(bus);
        ENTITIES.register(bus);
        MENUS.register(bus);
        bus.addListener((RegisterCapabilitiesEvent event) ->
                event.registerBlockEntity(Capabilities.ItemHandler.BLOCK, ENTITY.get(),
                        (entity, side) -> entity.automation()));
    }

    public static boolean isBlank(ItemStack stack) {
        return !stack.isEmpty() && BLANK_PATTERN.equals(BuiltInRegistries.ITEM.getKey(stack.getItem()));
    }

    @Override
    protected MapCodec<PatternOutputter> codec() {
        return CODEC;
    }

    @Override
    protected RenderShape getRenderShape(BlockState state) {
        return RenderShape.MODEL;
    }

    @Override
    public BlockEntity newBlockEntity(BlockPos pos, BlockState state) {
        return new PatternOutputterEntity(pos, state);
    }

    @Override
    public <T extends BlockEntity> BlockEntityTicker<T> getTicker(
            Level level, BlockState state, BlockEntityType<T> type) {
        if (!(level instanceof ServerLevel serverLevel)) return null;
        return createTickerHelper(type, ENTITY.get(),
                (world, pos, blockState, machine) -> PatternOutputterEntity.tick(serverLevel, machine));
    }

    @Override
    protected InteractionResult useWithoutItem(BlockState state, Level level, BlockPos pos,
                                               Player player, BlockHitResult hit) {
        if (!level.isClientSide && level.getBlockEntity(pos) instanceof PatternOutputterEntity machine) {
            player.openMenu(machine);
        }
        return InteractionResult.sidedSuccess(level.isClientSide);
    }

    @Override
    protected void onRemove(BlockState state, Level level, BlockPos pos, BlockState next, boolean moved) {
        if (!state.is(next.getBlock()) && !level.isClientSide
                && level.getBlockEntity(pos) instanceof PatternOutputterEntity machine) {
            machine.dropInventory();
        }
        super.onRemove(state, level, pos, next, moved);
    }
}
