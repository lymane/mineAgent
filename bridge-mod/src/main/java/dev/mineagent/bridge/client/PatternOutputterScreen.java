package dev.mineagent.bridge.client;

import dev.mineagent.bridge.pattern.PatternOutputter;
import dev.mineagent.bridge.pattern.PatternOutputterMenu;
import net.minecraft.client.gui.GuiGraphics;
import net.minecraft.client.gui.components.Button;
import net.minecraft.client.gui.screens.inventory.AbstractContainerScreen;
import net.minecraft.network.chat.Component;
import net.minecraft.world.entity.player.Inventory;
import net.minecraft.world.inventory.Slot;
import net.neoforged.bus.api.IEventBus;
import net.neoforged.neoforge.client.event.RegisterMenuScreensEvent;

public final class PatternOutputterScreen extends AbstractContainerScreen<PatternOutputterMenu> {
    private Button stop;

    public static void register(IEventBus bus) {
        bus.addListener((RegisterMenuScreensEvent event) ->
                event.register(PatternOutputter.MENU.get(), PatternOutputterScreen::new));
    }

    public PatternOutputterScreen(PatternOutputterMenu menu, Inventory inventory, Component title) {
        super(menu, inventory, title);
        imageHeight = 190;
        inventoryLabelY = 96;
    }

    @Override
    protected void init() {
        super.init();
        stop = addRenderableWidget(Button.builder(Component.translatable("gui.mineagent.pattern_outputter.stop"),
                button -> minecraft.gameMode.handleInventoryButtonClick(menu.containerId, 0))
                .bounds(leftPos + 126, topPos + 38, 42, 20).build());
    }

    @Override
    public void render(GuiGraphics graphics, int mouseX, int mouseY, float partialTick) {
        stop.active = menu.status() > 0 && menu.status() < 6;
        super.render(graphics, mouseX, mouseY, partialTick);
        renderTooltip(graphics, mouseX, mouseY);
    }

    @Override
    protected void renderBg(GuiGraphics graphics, float partialTick, int mouseX, int mouseY) {
        graphics.fill(leftPos, topPos, leftPos + imageWidth, topPos + imageHeight, 0xffe2e8ee);
        graphics.renderOutline(leftPos, topPos, imageWidth, imageHeight, 0xff445566);
        for (Slot slot : menu.slots) {
            int x = leftPos + slot.x - 1;
            int y = topPos + slot.y - 1;
            graphics.fill(x, y, x + 18, y + 18, 0xffaab7c4);
            graphics.renderOutline(x, y, 18, 18, 0xff677787);
        }
    }

    @Override
    protected void renderLabels(GuiGraphics graphics, int mouseX, int mouseY) {
        super.renderLabels(graphics, mouseX, mouseY);
        graphics.drawString(font, Component.translatable("gui.mineagent.pattern_outputter.input"), 8, 20, 0xff263447, false);
        graphics.drawString(font, Component.translatable("gui.mineagent.pattern_outputter.status." + menu.status(),
                menu.completed(), menu.total()), 8, 81, 0xff263447, false);
    }
}
