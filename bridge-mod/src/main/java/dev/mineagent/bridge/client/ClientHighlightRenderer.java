package dev.mineagent.bridge.client;

import com.google.gson.JsonArray;
import com.google.gson.JsonNull;
import com.google.gson.JsonObject;
import com.mojang.blaze3d.vertex.DefaultVertexFormat;
import com.mojang.blaze3d.vertex.PoseStack;
import com.mojang.blaze3d.vertex.VertexConsumer;
import com.mojang.blaze3d.vertex.VertexFormat;
import dev.mineagent.bridge.GameBridge;
import dev.mineagent.bridge.Json;
import net.minecraft.client.Camera;
import net.minecraft.client.Minecraft;
import net.minecraft.client.renderer.LevelRenderer;
import net.minecraft.client.renderer.MultiBufferSource;
import net.minecraft.client.renderer.RenderType;
import net.minecraft.core.BlockPos;
import net.minecraft.core.registries.BuiltInRegistries;
import net.minecraft.world.level.Level;
import net.minecraft.world.level.block.state.BlockState;
import net.minecraft.world.phys.Vec3;
import net.neoforged.neoforge.client.event.ClientPlayerNetworkEvent;
import net.neoforged.neoforge.client.event.RenderLevelStageEvent;
import net.neoforged.neoforge.common.NeoForge;

import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.OptionalDouble;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;

/**
 * Client-side timed wireframe outline highlighter for MineAgent M6.3.
 * Automatically clears on TTL expiry, dimension change, logout, LAN publish, or block removal.
 */
public final class ClientHighlightRenderer {
    private static final float SEE_THROUGH_ALPHA = 0.65f;
    private static final float FOREGROUND_ALPHA = 1.0f;

    private static final AtomicBoolean REGISTERED = new AtomicBoolean(false);
    private static final AtomicReference<HighlightState> ACTIVE_STATE = new AtomicReference<>();

    private record TrackedPos(BlockPos pos, String blockId) {}

    private record HighlightState(
            String dimension,
            List<TrackedPos> positions,
            long expiresAtMs,
            float r,
            float g,
            float b,
            String label,
            String colorHex,
            boolean seeThrough
    ) {}

    /**
     * Custom RenderType definitions for see-through block outlines.
     * Omits ITEM_ENTITY_TARGET so Fabulous graphics post-processing does not depth-composite the lines.
     */
    private static final class HighlightRenderTypes extends RenderType {
        private HighlightRenderTypes(
                String name,
                VertexFormat format,
                VertexFormat.Mode mode,
                int bufferSize,
                boolean affectsCrumbling,
                boolean sortOnUpload,
                Runnable setupState,
                Runnable clearState
        ) {
            super(name, format, mode, bufferSize, affectsCrumbling, sortOnUpload, setupState, clearState);
        }

        static final RenderType SEE_THROUGH_LINES = create(
                "mineagent_see_through_lines",
                DefaultVertexFormat.POSITION_COLOR_NORMAL,
                VertexFormat.Mode.LINES,
                1536,
                false,
                false,
                CompositeState.builder()
                        .setShaderState(RENDERTYPE_LINES_SHADER)
                        .setLineState(new LineStateShard(OptionalDouble.empty()))
                        .setLayeringState(VIEW_OFFSET_Z_LAYERING)
                        .setTransparencyState(TRANSLUCENT_TRANSPARENCY)
                        .setWriteMaskState(COLOR_WRITE)
                        .setCullState(NO_CULL)
                        .setDepthTestState(NO_DEPTH_TEST)
                        .createCompositeState(false)
        );
    }

    private ClientHighlightRenderer() {}

    public static void registerListeners() {
        if (!REGISTERED.compareAndSet(false, true)) return;
        NeoForge.EVENT_BUS.addListener(RenderLevelStageEvent.class, ClientHighlightRenderer::onRenderLevelStage);
        NeoForge.EVENT_BUS.addListener(ClientPlayerNetworkEvent.LoggingOut.class, event -> clearAll());
    }

    public static JsonObject worldNotLoaded(String action) {
        JsonObject err = Json.obj();
        err.addProperty("ok", false);
        err.addProperty("action", action);
        err.addProperty("active", false);
        err.addProperty("reason", "world_not_loaded");
        err.addProperty("note", "No active client world loaded.");
        return err;
    }

    public static JsonObject setHighlight(
            String dimension,
            List<BlockPos> rawPositions,
            int durationSeconds,
            String label,
            String hexColor,
            String expectedBlockId
    ) {
        return setHighlight(dimension, rawPositions, durationSeconds, label, hexColor, expectedBlockId, true);
    }

    public static JsonObject setHighlight(
            String dimension,
            List<BlockPos> rawPositions,
            int durationSeconds,
            String label,
            String hexColor,
            String expectedBlockId,
            boolean seeThrough
    ) {
        Minecraft mc = Minecraft.getInstance();
        if (mc.level == null || mc.player == null) {
            return worldNotLoaded("highlight");
        }
        return applyValidatedHighlight(
                mc.level, dimension, rawPositions, durationSeconds, label, hexColor, expectedBlockId, seeThrough);
    }

    public static JsonObject applyValidatedHighlight(
            Level level,
            String dimension,
            List<BlockPos> rawPositions,
            int durationSeconds,
            String label,
            String hexColor,
            String expectedBlockId,
            boolean seeThrough
    ) {
        if (level == null) {
            return worldNotLoaded("highlight");
        }
        String currentDim = level.dimension().location().toString();
        if (!currentDim.equals(dimension)) {
            JsonObject err = Json.obj();
            err.addProperty("ok", false);
            err.addProperty("action", "highlight");
            err.addProperty("active", false);
            err.addProperty("dimension", dimension);
            err.addProperty("reason", "dimension_mismatch");
            err.addProperty("note", "Player is currently in " + currentDim + ", not " + dimension + ".");
            return err;
        }

        int clampedSeconds = Math.max(1, Math.min(120, durationSeconds));
        String colorHex = normalizeColor(hexColor);
        int rgb = Integer.parseInt(colorHex.substring(1), 16);
        float r = ((rgb >> 16) & 0xFF) / 255.0f;
        float g = ((rgb >> 8) & 0xFF) / 255.0f;
        float b = (rgb & 0xFF) / 255.0f;
        String expected = expectedBlockId == null || expectedBlockId.isBlank() ? null : expectedBlockId.trim();

        List<TrackedPos> tracked = new ArrayList<>(rawPositions.size());
        JsonArray posArr = Json.arr();
        JsonArray invalidArr = Json.arr();
        String firstInvalidReason = null;

        for (BlockPos p : rawPositions) {
            if (!level.isLoaded(p)) {
                if (firstInvalidReason == null) firstInvalidReason = "chunk_unloaded";
                invalidArr.add(invalidEntry(p, "chunk_unloaded", null, expected));
                continue;
            }
            BlockState state = level.getBlockState(p);
            String actualId = String.valueOf(BuiltInRegistries.BLOCK.getKey(state.getBlock()));
            if (state.isAir()) {
                if (firstInvalidReason == null) firstInvalidReason = "block_removed";
                invalidArr.add(invalidEntry(p, "block_removed", actualId, expected));
                continue;
            }
            if (expected != null && !expected.equals(actualId)) {
                if (firstInvalidReason == null) firstInvalidReason = "block_replaced";
                invalidArr.add(invalidEntry(p, "block_replaced", actualId, expected));
                continue;
            }
            tracked.add(new TrackedPos(p.immutable(), actualId));
            JsonObject po = Json.obj();
            po.addProperty("x", p.getX());
            po.addProperty("y", p.getY());
            po.addProperty("z", p.getZ());
            posArr.add(po);
        }

        if (tracked.isEmpty()) {
            JsonObject fail = Json.obj();
            fail.addProperty("ok", false);
            fail.addProperty("action", "highlight");
            fail.addProperty("active", false);
            fail.addProperty("dimension", dimension);
            fail.add("positions", Json.arr());
            fail.add("invalidPositions", invalidArr);
            fail.add("durationSeconds", JsonNull.INSTANCE);
            fail.add("expiresAt", JsonNull.INSTANCE);
            if (label != null && !label.isBlank()) fail.addProperty("label", label.trim());
            else fail.add("label", JsonNull.INSTANCE);
            fail.add("color", JsonNull.INSTANCE);
            fail.addProperty("seeThrough", seeThrough);
            fail.addProperty("reason", firstInvalidReason == null ? "invalid_target" : firstInvalidReason);
            fail.addProperty("note", "No valid loaded target blocks remained to highlight.");
            return fail;
        }

        long expiresAtMs = System.currentTimeMillis() + clampedSeconds * 1000L;
        ACTIVE_STATE.set(new HighlightState(
                dimension, List.copyOf(tracked), expiresAtMs, r, g, b, label, colorHex, seeThrough));

        JsonObject out = Json.obj();
        out.addProperty("ok", true);
        out.addProperty("action", "highlight");
        out.addProperty("active", true);
        out.addProperty("dimension", dimension);
        out.add("positions", posArr);
        if (invalidArr.size() > 0) {
            out.add("invalidPositions", invalidArr);
            out.addProperty("partial", true);
        }
        out.addProperty("durationSeconds", clampedSeconds);
        out.addProperty("expiresAt", Instant.ofEpochMilli(expiresAtMs).toString());
        if (label != null && !label.isBlank()) out.addProperty("label", label.trim());
        else out.add("label", JsonNull.INSTANCE);
        out.addProperty("color", colorHex);
        out.addProperty("seeThrough", seeThrough);
        out.add("reason", JsonNull.INSTANCE);
        out.add("note", JsonNull.INSTANCE);
        return out;
    }

    private static JsonObject invalidEntry(BlockPos p, String reason, String actualBlockId, String expectedBlockId) {
        JsonObject o = Json.obj();
        o.addProperty("x", p.getX());
        o.addProperty("y", p.getY());
        o.addProperty("z", p.getZ());
        o.addProperty("reason", reason);
        if (actualBlockId != null) o.addProperty("actualBlockId", actualBlockId);
        else o.add("actualBlockId", JsonNull.INSTANCE);
        if (expectedBlockId != null) o.addProperty("expectedBlockId", expectedBlockId);
        else o.add("expectedBlockId", JsonNull.INSTANCE);
        return o;
    }

    public static JsonObject clearAll() {
        HighlightState prev = ACTIVE_STATE.getAndSet(null);
        int clearedCount = prev == null ? 0 : prev.positions().size();

        JsonObject out = Json.obj();
        out.addProperty("ok", true);
        out.addProperty("action", "clear");
        out.addProperty("active", false);
        out.addProperty("clearedCount", clearedCount);
        out.add("dimension", JsonNull.INSTANCE);
        out.add("positions", Json.arr());
        out.add("durationSeconds", JsonNull.INSTANCE);
        out.add("expiresAt", JsonNull.INSTANCE);
        out.add("label", JsonNull.INSTANCE);
        out.add("color", JsonNull.INSTANCE);
        out.add("reason", JsonNull.INSTANCE);
        out.add("note", JsonNull.INSTANCE);
        return out;
    }

    private static void onRenderLevelStage(RenderLevelStageEvent event) {
        if (event.getStage() != RenderLevelStageEvent.Stage.AFTER_TRANSLUCENT_BLOCKS) return;
        HighlightState state = ACTIVE_STATE.get();
        if (state == null) return;

        Minecraft mc = Minecraft.getInstance();
        if (mc.level == null || mc.player == null) {
            ACTIVE_STATE.compareAndSet(state, null);
            return;
        }
        if (System.currentTimeMillis() >= state.expiresAtMs()) {
            ACTIVE_STATE.compareAndSet(state, null);
            return;
        }
        if (GameBridge.running() && GameBridge.server().isPublished()) {
            ACTIVE_STATE.compareAndSet(state, null);
            return;
        }
        String currentDim = mc.level.dimension().location().toString();
        if (!currentDim.equals(state.dimension())) {
            ACTIVE_STATE.compareAndSet(state, null);
            return;
        }

        List<TrackedPos> remaining = new ArrayList<>(state.positions().size());
        boolean pruned = false;
        for (TrackedPos tp : state.positions()) {
            if (!mc.level.isLoaded(tp.pos())) {
                pruned = true;
                continue;
            }
            BlockState curState = mc.level.getBlockState(tp.pos());
            if (curState.isAir()) {
                pruned = true;
                continue;
            }
            String curBlockId = String.valueOf(BuiltInRegistries.BLOCK.getKey(curState.getBlock()));
            if (!tp.blockId().equals(curBlockId)) {
                pruned = true;
                continue;
            }
            remaining.add(tp);
        }
        if (remaining.isEmpty()) {
            ACTIVE_STATE.compareAndSet(state, null);
            return;
        }
        if (pruned) {
            HighlightState prunedState = new HighlightState(
                    state.dimension(), List.copyOf(remaining), state.expiresAtMs(),
                    state.r(), state.g(), state.b(), state.label(), state.colorHex(),
                    state.seeThrough());
            if (!ACTIVE_STATE.compareAndSet(state, prunedState)) {
                HighlightState latest = ACTIVE_STATE.get();
                if (latest == null || !currentDim.equals(latest.dimension())) {
                    return;
                }
                state = latest;
                remaining = state.positions();
            } else {
                state = prunedState;
            }
        }

        PoseStack poseStack = event.getPoseStack();
        Camera camera = event.getCamera();
        if (poseStack == null || camera == null) return;

        Vec3 camPos = camera.getPosition();
        MultiBufferSource.BufferSource bufferSource = mc.renderBuffers().bufferSource();

        if (state.seeThrough()) {
            RenderType seeThroughType = HighlightRenderTypes.SEE_THROUGH_LINES;
            VertexConsumer seeThroughConsumer = bufferSource.getBuffer(seeThroughType);
            drawHighlightBoxes(poseStack, seeThroughConsumer, remaining, camPos,
                    state.r(), state.g(), state.b(), SEE_THROUGH_ALPHA);
            bufferSource.endBatch(seeThroughType);
        }

        VertexConsumer foregroundConsumer = bufferSource.getBuffer(RenderType.lines());
        drawHighlightBoxes(poseStack, foregroundConsumer, remaining, camPos,
                state.r(), state.g(), state.b(), FOREGROUND_ALPHA);
        bufferSource.endBatch(RenderType.lines());
    }

    private static void drawHighlightBoxes(
            PoseStack poseStack,
            VertexConsumer consumer,
            List<TrackedPos> positions,
            Vec3 camPos,
            float r,
            float g,
            float b,
            float alpha
    ) {
        for (TrackedPos tp : positions) {
            BlockPos p = tp.pos();
            poseStack.pushPose();
            try {
                poseStack.translate(
                        p.getX() - camPos.x - 0.004,
                        p.getY() - camPos.y - 0.004,
                        p.getZ() - camPos.z - 0.004);
                LevelRenderer.renderLineBox(
                        poseStack, consumer,
                        0.0, 0.0, 0.0,
                        1.008, 1.008, 1.008,
                        r, g, b, alpha);
            } finally {
                poseStack.popPose();
            }
        }
    }

    private static String normalizeColor(String hexColor) {
        if (hexColor == null || hexColor.isBlank()) return "#38BDF8";
        String trimmed = hexColor.trim();
        if (trimmed.matches("^#[0-9a-fA-F]{6}$")) {
            return trimmed.toUpperCase();
        }
        return "#38BDF8";
    }
}
