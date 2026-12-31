package dev.mineagent.bridge.multiblock;

import java.util.Collections;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.TreeMap;

/**
 * Pure-JDK whitelist filter for block state properties and display names carried in snapshots.
 * Excludes operational, fluid, energy, inventory, redstone, and arbitrary NBT-like data.
 */
public final class DisplayStateFilter {
    public static final int MAX_PROPERTIES = 16;
    public static final int MAX_VALUE_LENGTH = 32;
    public static final int MAX_DISPLAY_NAME_LENGTH = 128;

    public static final Set<String> ALLOWED_KEYS = Set.of(
            "facing",
            "horizontal_facing",
            "axis",
            "half",
            "type",
            "shape",
            "top",
            "bottom",
            "rotation",
            "attachment",
            "hinge",
            "open",
            "part",
            "face"
    );

    private DisplayStateFilter() {}

    /** Filters raw block state properties using {@link #ALLOWED_KEYS} and {@link #MAX_PROPERTIES}. */
    public static Map<String, String> filter(Map<String, String> rawProperties) {
        return filter(rawProperties, ALLOWED_KEYS, MAX_PROPERTIES);
    }

    /**
     * Filters raw block state properties against an explicit key whitelist and property cap.
     * Returned map is deterministically sorted by key and unmodifiable.
     */
    public static Map<String, String> filter(
            Map<String, String> rawProperties,
            Set<String> allowedKeys,
            int maxProperties
    ) {
        Objects.requireNonNull(allowedKeys, "allowedKeys");
        if (maxProperties < 0) {
            throw new IllegalArgumentException("maxProperties must be non-negative: " + maxProperties);
        }
        if (rawProperties == null || rawProperties.isEmpty() || maxProperties == 0 || allowedKeys.isEmpty()) {
            return Map.of();
        }

        TreeMap<String, String> candidates = new TreeMap<>();
        for (Map.Entry<String, String> entry : rawProperties.entrySet()) {
            String key = entry.getKey();
            String value = entry.getValue();
            if (key == null || value == null) {
                continue;
            }
            if (!allowedKeys.contains(key)) {
                continue;
            }
            if (!isSafeValue(value)) {
                continue;
            }
            candidates.put(key, value);
        }

        if (candidates.isEmpty()) {
            return Map.of();
        }

        if (candidates.size() <= maxProperties) {
            return Collections.unmodifiableMap(candidates);
        }

        TreeMap<String, String> capped = new TreeMap<>();
        int count = 0;
        for (Map.Entry<String, String> entry : candidates.entrySet()) {
            if (count >= maxProperties) {
                break;
            }
            capped.put(entry.getKey(), entry.getValue());
            count++;
        }
        return Collections.unmodifiableMap(capped);
    }

    /** Returns true iff value matches {@code [a-z0-9_]{1,32}}. */
    public static boolean isSafeValue(String value) {
        if (value == null || value.isEmpty() || value.length() > MAX_VALUE_LENGTH) {
            return false;
        }
        for (int i = 0; i < value.length(); i++) {
            char c = value.charAt(i);
            boolean ok = (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '_';
            if (!ok) {
                return false;
            }
        }
        return true;
    }

    /** Strips control characters, trims whitespace, and caps length for safe display names. */
    public static String sanitizeDisplayName(String rawName) {
        if (rawName == null || rawName.isEmpty()) {
            return null;
        }
        StringBuilder sb = new StringBuilder(Math.min(rawName.length(), MAX_DISPLAY_NAME_LENGTH));
        for (int i = 0; i < rawName.length() && sb.length() < MAX_DISPLAY_NAME_LENGTH; i++) {
            char c = rawName.charAt(i);
            if (c < 0x20 || c == 0x7F) {
                continue;
            }
            sb.append(c);
        }
        String cleaned = sb.toString().trim();
        return cleaned.isEmpty() ? null : cleaned;
    }
}
