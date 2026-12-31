package dev.mineagent.bridge.multiblock;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;
import java.util.function.Supplier;
import java.util.regex.Pattern;

/**
 * Thread-safe, memory-only whitelist registry backing {@code DiagnosisStructureSource}.
 * Zero Minecraft or optional mod imports.
 *
 * <p>Only normalized {@code mineagent:diagnosis/<id>} resource IDs that were explicitly
 * registered may be resolved. Unregistered IDs, foreign namespaces, and path traversal
 * segments always fail hard instead of falling back to any built-in/debug schematic.
 */
public final class DiagnosisStructureRegistry {
    public static final String ALLOWED_NAMESPACE = "mineagent";
    public static final String ALLOWED_PATH_PREFIX = "diagnosis/";

    private static final Pattern SAFE_ID_PATTERN =
            Pattern.compile("^[a-z0-9_.-]+:[a-z0-9/._-]+$");

    private final Map<String, Entry> entries = new LinkedHashMap<>();
    private final AtomicInteger activeStreams = new AtomicInteger();
    private final AtomicLong totalOpenedStreams = new AtomicLong();
    private final AtomicLong totalClosedStreams = new AtomicLong();

    private static final class Entry {
        final String resourceId;
        final StructureSnapshot snapshot;
        final Supplier<byte[]> nbtSupplier;
        volatile byte[] cachedNbtBytes;

        Entry(String resourceId, StructureSnapshot snapshot, Supplier<byte[]> nbtSupplier) {
            this.resourceId = resourceId;
            this.snapshot = snapshot;
            this.nbtSupplier = nbtSupplier;
        }

        byte[] nbtBytes() throws IOException {
            byte[] cached = cachedNbtBytes;
            if (cached != null) {
                return cached;
            }
            if (nbtSupplier == null) {
                throw new IOException("No memory NBT stream supplier registered for " + resourceId);
            }
            synchronized (this) {
                if (cachedNbtBytes == null) {
                    byte[] produced = nbtSupplier.get();
                    if (produced == null || produced.length == 0) {
                        throw new IOException("Empty memory NBT payload for " + resourceId);
                    }
                    cachedNbtBytes = produced.clone();
                }
                return cachedNbtBytes;
            }
        }

        void releaseBytes() {
            synchronized (this) {
                cachedNbtBytes = null;
            }
        }
    }

    private final class TrackedByteArrayInputStream extends ByteArrayInputStream {
        private final AtomicBoolean closed = new AtomicBoolean(false);

        TrackedByteArrayInputStream(byte[] buf) {
            super(buf);
            activeStreams.incrementAndGet();
            totalOpenedStreams.incrementAndGet();
        }

        @Override
        public void close() throws IOException {
            try {
                super.close();
            } finally {
                if (closed.compareAndSet(false, true)) {
                    activeStreams.decrementAndGet();
                    totalClosedStreams.incrementAndGet();
                }
            }
        }
    }

    /** Validates and normalizes a whitelist diagnosis resource ID. */
    public static String validateResourceId(String rawId) {
        if (rawId == null || rawId.isBlank()) {
            throw new IllegalArgumentException("unregistered_diagnosis_structure: blank resource id");
        }
        String id = rawId.trim().toLowerCase(Locale.ROOT);
        if (id.indexOf('\\') >= 0 || id.indexOf('\0') >= 0 || !SAFE_ID_PATTERN.matcher(id).matches()) {
            throw new IllegalArgumentException("invalid_diagnosis_structure_id: " + rawId);
        }
        int colon = id.indexOf(':');
        if (colon <= 0) {
            throw new IllegalArgumentException("invalid_diagnosis_structure_id: " + rawId);
        }
        String namespace = id.substring(0, colon);
        String path = id.substring(colon + 1);
        if (!ALLOWED_NAMESPACE.equals(namespace)) {
            throw new IllegalArgumentException("disallowed_diagnosis_namespace: " + rawId);
        }
        if (!path.startsWith(ALLOWED_PATH_PREFIX) || path.length() <= ALLOWED_PATH_PREFIX.length()) {
            throw new IllegalArgumentException("disallowed_diagnosis_path: " + rawId);
        }
        if (hasUnsafePathSegment(path)) {
            throw new IllegalArgumentException("invalid_diagnosis_structure_path: " + rawId);
        }
        return id;
    }

    private static boolean hasUnsafePathSegment(String path) {
        String[] parts = path.split("/", -1);
        for (String part : parts) {
            if (part.isEmpty() || ".".equals(part) || "..".equals(part)) {
                return true;
            }
        }
        return false;
    }

    /** Maps a StructureSource.open(path, pack) request strictly to a whitelist resource ID or null. */
    private static String normalizeOpenPath(String rawPath, String pack) {
        if (pack != null && !pack.isBlank()) {
            return null;
        }
        if (rawPath == null || rawPath.isBlank()) {
            return null;
        }
        String p = rawPath.trim().toLowerCase(Locale.ROOT);
        if (p.indexOf('\\') >= 0 || p.indexOf('\0') >= 0) {
            return null;
        }
        if (p.endsWith(".nbt")) {
            p = p.substring(0, p.length() - 4);
        }
        String candidate;
        if (p.startsWith(ALLOWED_NAMESPACE + ":")) {
            String rest = p.substring(ALLOWED_NAMESPACE.length() + 1);
            if (rest.startsWith("ponder/")) {
                rest = rest.substring("ponder/".length());
            }
            candidate = ALLOWED_NAMESPACE + ":" + rest;
        } else {
            if (p.startsWith("assets/" + ALLOWED_NAMESPACE + "/ponder/")) {
                p = p.substring(("assets/" + ALLOWED_NAMESPACE + "/ponder/").length());
            } else if (p.startsWith("ponder/")) {
                p = p.substring("ponder/".length());
            }
            if (p.indexOf(':') >= 0) {
                return null;
            }
            candidate = ALLOWED_NAMESPACE + ":" + p;
        }
        try {
            return validateResourceId(candidate);
        } catch (IllegalArgumentException ignored) {
            return null;
        }
    }

    public synchronized void register(String resourceId, StructureSnapshot snapshot, Supplier<byte[]> nbtSupplier) {
        String normalized = validateResourceId(resourceId);
        Objects.requireNonNull(snapshot, "snapshot");
        entries.put(normalized, new Entry(normalized, snapshot, nbtSupplier));
    }

    public synchronized boolean contains(String resourceId) {
        try {
            String normalized = validateResourceId(resourceId);
            return entries.containsKey(normalized);
        } catch (IllegalArgumentException ignored) {
            return false;
        }
    }

    public synchronized StructureSnapshot requireSnapshot(String resourceId) {
        String normalized = validateResourceId(resourceId);
        Entry entry = entries.get(normalized);
        if (entry == null) {
            throw new IllegalArgumentException("unregistered_diagnosis_structure: " + normalized);
        }
        return entry.snapshot;
    }

    /**
     * Opens a tracked memory-only InputStream for a registered whitelist structure.
     * Returns {@code null} for unregistered IDs, non-null pack overrides, or unsafe paths.
     */
    public InputStream openTrackedStream(String pathOrId, String pack) throws IOException {
        String normalized = normalizeOpenPath(pathOrId, pack);
        if (normalized == null) {
            return null;
        }
        Entry entry;
        synchronized (this) {
            entry = entries.get(normalized);
        }
        if (entry == null) {
            return null;
        }
        return new TrackedByteArrayInputStream(entry.nbtBytes());
    }

    public synchronized boolean unregister(String resourceId) {
        String normalized;
        try {
            normalized = validateResourceId(resourceId);
        } catch (IllegalArgumentException ignored) {
            return false;
        }
        Entry removed = entries.remove(normalized);
        if (removed != null) {
            removed.releaseBytes();
            return true;
        }
        return false;
    }

    public synchronized void clear() {
        for (Entry entry : entries.values()) {
            entry.releaseBytes();
        }
        entries.clear();
    }

    public synchronized Set<String> registeredIds() {
        return Collections.unmodifiableSet(new java.util.LinkedHashSet<>(entries.keySet()));
    }

    public synchronized List<String> registeredIdList() {
        return List.copyOf(entries.keySet());
    }

    public int activeStreamCount() {
        return activeStreams.get();
    }

    public long totalOpenedStreams() {
        return totalOpenedStreams.get();
    }

    public long totalClosedStreams() {
        return totalClosedStreams.get();
    }
}
