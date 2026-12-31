package dev.mineagent.bridge.multiblock.ponder;

import com.nododiiiii.ponderer.runtime.api.CompilationResult;
import com.nododiiiii.ponderer.runtime.api.PonderSceneViewOffsetAccess;
import com.nododiiiii.ponderer.runtime.api.RuntimeFeature;
import com.nododiiiii.ponderer.runtime.api.RuntimeFeatures;
import com.nododiiiii.ponderer.runtime.viewer.PonderFreePreview;
import com.nododiiiii.ponderer.runtime.viewer.PonderUiPreviewAccess;
import dev.mineagent.bridge.MineAgentBridge;
import dev.mineagent.bridge.multiblock.BlockCoord;
import dev.mineagent.bridge.multiblock.PonderSceneSpec;
import net.createmod.ponder.api.PonderPalette;
import net.createmod.ponder.foundation.PonderScene;
import net.createmod.ponder.foundation.ui.PonderUI;
import net.minecraft.world.phys.AABB;

import java.util.List;
import java.util.Locale;
import java.util.Objects;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Detached single-scene {@link PonderUI} subclass owned by MineAgent.
 *
 * <ul>
 *   <li>Starts playback once in {@link #init()} without resetting on window resize.</li>
 *   <li>Replays strictly from the virtual {@code PonderLevel} backup; never calls
 *       {@code PonderIndex.reload()} or touches native hold-W scenes.</li>
 *   <li>Guarantees idempotent {@code PlaybackSession.close()} inside {@link #removed()}'s
 *       {@code finally} block.</li>
 *   <li>Supports optional virtual-scene AABB outline fallback for empty air cells when
 *       native {@code highlight_section} is not visible in-game.</li>
 * </ul>
 */
public final class DiagnosisPonderUI extends PonderUI {
    private final CompilationResult compiled;
    private final List<PonderSceneSpec.HighlightTarget> emptySpaceOutlines;
    private final boolean useEmptySpaceOutlineFallback;
    private final Runnable onReplay;
    private final Runnable onClosed;
    private final AtomicBoolean closed = new AtomicBoolean(false);
    private AutoCloseable playerEnhancementLease;
    private boolean started;

    public DiagnosisPonderUI(
            CompilationResult compiled,
            List<PonderSceneSpec.HighlightTarget> emptySpaceOutlines,
            boolean useEmptySpaceOutlineFallback,
            Runnable onReplay,
            Runnable onClosed
    ) {
        super(List.of(Objects.requireNonNull(compiled, "compiled").scene()));
        this.compiled = compiled;
        this.emptySpaceOutlines = emptySpaceOutlines == null ? List.of() : List.copyOf(emptySpaceOutlines);
        this.useEmptySpaceOutlineFallback = useEmptySpaceOutlineFallback;
        this.onReplay = onReplay != null ? onReplay : () -> {};
        this.onClosed = onClosed != null ? onClosed : () -> {};
    }

    public CompilationResult compiled() {
        return compiled;
    }

    @Override
    protected void init() {
        acquirePlayerEnhancements();
        try {
            super.init();
            if (!started) {
                started = true;
                PonderScene scene = compiled.scene();
                if (scene != null) {
                    scene.begin();
                }
            }
        } catch (Throwable t) {
            releasePlayerEnhancements();
            throw t;
        }
    }

    private void acquirePlayerEnhancements() {
        if (playerEnhancementLease != null || closed.get()) {
            return;
        }
        if (RuntimeFeatures.enabled(RuntimeFeature.PLAYER)) {
            try {
                playerEnhancementLease = RuntimeFeatures.requestPlayerEnhancements("mineagent:diagnosis");
            } catch (Throwable t) {
                MineAgentBridge.LOG.warn("[mineagent] failed to request Ponderer Lib player enhancements: {}", t.toString());
            }
        }
    }

    private void releasePlayerEnhancements() {
        AutoCloseable lease = playerEnhancementLease;
        playerEnhancementLease = null;
        if (lease != null) {
            try {
                lease.close();
            } catch (Throwable t) {
                MineAgentBridge.LOG.warn("[mineagent] failed to release Ponderer Lib player enhancements: {}", t.toString());
            }
        }
    }

    @Override
    public void tick() {
        super.tick();
        if (useEmptySpaceOutlineFallback && !emptySpaceOutlines.isEmpty()) {
            PonderScene scene = getActiveScene();
            if (scene != null) {
                int currentTick = scene.getCurrentTime();
                for (int i = 0; i < emptySpaceOutlines.size(); i++) {
                    PonderSceneSpec.HighlightTarget target = emptySpaceOutlines.get(i);
                    int endTick = target.startTick() + target.durationTicks();
                    if (currentTick >= target.startTick() && currentTick < endTick) {
                        BlockCoord pos = target.localPos();
                        AABB box = new AABB(pos.x(), pos.y(), pos.z(), pos.x() + 1, pos.y() + 1, pos.z() + 1);
                        scene.getOutliner()
                                .showAABB("mineagent_empty_outline_" + i, box)
                                .lineWidth(1.0f / 16.0f)
                                .colored(resolvePalette(target.color()).getColor());
                    }
                }
            }
        }
    }

    @Override
    protected void replay() {
        PonderScene scene = getActiveScene();
        if (scene != null) {
            if ((Object) this instanceof PonderUiPreviewAccess previewAccess) {
                PonderFreePreview freePreview = previewAccess.ponderer$getFreePreview();
                if (freePreview != null) {
                    freePreview.stop();
                }
            }
            if ((Object) scene instanceof PonderSceneViewOffsetAccess viewOffset) {
                viewOffset.ponderer$resetViewOffset();
            }
            scene.getWorld().restore();
            scene.begin();
            onReplay.run();
        }
    }

    /** Programmatic replay trigger for verification commands and lifecycle tests. */
    public void triggerReplay() {
        replay();
    }

    @Override
    public void removed() {
        try {
            super.removed();
        } finally {
            closeSessionOnce();
        }
    }

    /** Idempotently releases the underlying PlaybackSession and invokes the owner callback. */
    public void closeSessionOnce() {
        if (!closed.compareAndSet(false, true)) {
            return;
        }
        try {
            if (compiled.playback() != null) {
                compiled.playback().close();
            }
        } finally {
            try {
                releasePlayerEnhancements();
            } finally {
                onClosed.run();
            }
        }
    }

    private static PonderPalette resolvePalette(String color) {
        if (color == null || color.isBlank()) {
            return PonderPalette.RED;
        }
        return switch (color.trim().toLowerCase(Locale.ROOT)) {
            case "green" -> PonderPalette.GREEN;
            case "blue" -> PonderPalette.BLUE;
            case "white" -> PonderPalette.WHITE;
            case "black" -> PonderPalette.BLACK;
            case "input" -> PonderPalette.INPUT;
            case "output" -> PonderPalette.OUTPUT;
            default -> PonderPalette.RED;
        };
    }
}
