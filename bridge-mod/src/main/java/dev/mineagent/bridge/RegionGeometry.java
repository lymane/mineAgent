package dev.mineagent.bridge;

import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import net.minecraft.core.BlockPos;

import java.math.BigInteger;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;

/**
 * Immutable 3D region geometry (cuboid or XZ polygon + Y range) matching Advisor's
 * exact floor-rounded, doubled-integer inclusion semantics in {@code advisor/src/regions.ts}.
 */
public final class RegionGeometry {
    private static final long SAFE_FAST_COORD_LIMIT = 100_000_000L;

    private final String id;
    private final String name;
    private final String type;
    private final String dimension;
    private final String kind; // "cuboid" | "polygon"
    private final int minX;
    private final int maxX;
    private final int minY;
    private final int maxY;
    private final int minZ;
    private final int maxZ;
    private final int[] vx;
    private final int[] vz;
    private final boolean useFastLong;
    private final String signature;

    private RegionGeometry(
            String id,
            String name,
            String type,
            String dimension,
            String kind,
            int minX,
            int maxX,
            int minY,
            int maxY,
            int minZ,
            int maxZ,
            int[] vx,
            int[] vz
    ) {
        this.id = id;
        this.name = name;
        this.type = type;
        this.dimension = dimension;
        this.kind = kind;
        this.minX = minX;
        this.maxX = maxX;
        this.minY = minY;
        this.maxY = maxY;
        this.minZ = minZ;
        this.maxZ = maxZ;
        this.vx = vx;
        this.vz = vz;
        this.useFastLong = isSafeFastRange(minX, maxX, minZ, maxZ);
        this.signature = buildSignature();
    }

    public static RegionGeometry parse(JsonObject obj) {
        if (obj == null) {
            throw new IllegalArgumentException("region entry must be an object");
        }
        String id = Json.str(obj, "id", "").trim();
        if (id.isEmpty()) {
            throw new IllegalArgumentException("region.id is required");
        }
        String dimension = Json.str(obj, "dimension", "").trim();
        if (dimension.isEmpty()) {
            throw new IllegalArgumentException("region.dimension is required for region '" + id + "'");
        }
        String name = Json.str(obj, "name", id);
        if (name == null || name.isBlank()) name = id;
        String type = Json.str(obj, "type", "custom");
        if (type == null || type.isBlank()) type = "custom";

        JsonObject geom = Json.sub(obj, "geometry");
        if (geom == null) {
            throw new IllegalArgumentException("region.geometry is required for region '" + id + "'");
        }
        String kind = Json.str(geom, "kind", "").trim();
        if ("cuboid".equals(kind)) {
            int minX = requireInt(geom, "minX", id);
            int maxX = requireInt(geom, "maxX", id);
            int minY = requireInt(geom, "minY", id);
            int maxY = requireInt(geom, "maxY", id);
            int minZ = requireInt(geom, "minZ", id);
            int maxZ = requireInt(geom, "maxZ", id);
            if (minX > maxX || minY > maxY || minZ > maxZ) {
                throw new IllegalArgumentException("cuboid bounds are inverted for region '" + id + "'");
            }
            return new RegionGeometry(id, name, type, dimension, "cuboid",
                    minX, maxX, minY, maxY, minZ, maxZ, null, null);
        }

        if ("polygon".equals(kind)) {
            int minY = requireInt(geom, "minY", id);
            int maxY = requireInt(geom, "maxY", id);
            if (minY > maxY) {
                throw new IllegalArgumentException("polygon minY > maxY for region '" + id + "'");
            }
            JsonElement vertsEl = geom.get("vertices");
            if (vertsEl == null || !vertsEl.isJsonArray()) {
                throw new IllegalArgumentException("polygon vertices array is required for region '" + id + "'");
            }
            JsonArray vertsArr = vertsEl.getAsJsonArray();
            if (vertsArr.size() < 3) {
                throw new IllegalArgumentException("polygon requires at least 3 vertices for region '" + id + "'");
            }

            int n = vertsArr.size();
            int[] vx = new int[n];
            int[] vz = new int[n];
            int calcMinX = Integer.MAX_VALUE;
            int calcMaxX = Integer.MIN_VALUE;
            int calcMinZ = Integer.MAX_VALUE;
            int calcMaxZ = Integer.MIN_VALUE;
            for (int i = 0; i < n; i++) {
                JsonElement el = vertsArr.get(i);
                if (!el.isJsonObject()) {
                    throw new IllegalArgumentException("polygon vertex[" + i + "] must be an object for region '" + id + "'");
                }
                JsonObject vo = el.getAsJsonObject();
                int x = requireInt(vo, "x", id + ".vertices[" + i + "]");
                int z = requireInt(vo, "z", id + ".vertices[" + i + "]");
                vx[i] = x;
                vz[i] = z;
                if (x < calcMinX) calcMinX = x;
                if (x > calcMaxX) calcMaxX = x;
                if (z < calcMinZ) calcMinZ = z;
                if (z > calcMaxZ) calcMaxZ = z;
            }

            BigInteger area2 = BigInteger.ZERO;
            for (int i = 0; i < n; i++) {
                int next = (i + 1) % n;
                BigInteger t1 = BigInteger.valueOf(vx[i]).multiply(BigInteger.valueOf(vz[next]));
                BigInteger t2 = BigInteger.valueOf(vx[next]).multiply(BigInteger.valueOf(vz[i]));
                area2 = area2.add(t1.subtract(t2));
            }
            if (area2.signum() == 0) {
                throw new IllegalArgumentException("polygon has zero area for region '" + id + "'");
            }

            int minX = calcMinX;
            int maxX = calcMaxX;
            int minZ = calcMinZ;
            int maxZ = calcMaxZ;
            JsonObject bbox = Json.sub(geom, "bbox");
            if (bbox != null) {
                int bMinX = requireInt(bbox, "minX", id + ".bbox");
                int bMaxX = requireInt(bbox, "maxX", id + ".bbox");
                int bMinZ = requireInt(bbox, "minZ", id + ".bbox");
                int bMaxZ = requireInt(bbox, "maxZ", id + ".bbox");
                if (bMinX > bMaxX || bMinZ > bMaxZ) {
                    throw new IllegalArgumentException("polygon bbox is inverted for region '" + id + "'");
                }
                minX = Math.min(bMinX, calcMinX);
                maxX = Math.max(bMaxX, calcMaxX);
                minZ = Math.min(bMinZ, calcMinZ);
                maxZ = Math.max(bMaxZ, calcMaxZ);
            }

            return new RegionGeometry(id, name, type, dimension, "polygon",
                    minX, maxX, minY, maxY, minZ, maxZ, vx, vz);
        }

        throw new IllegalArgumentException("unsupported geometry kind '" + kind + "' for region '" + id + "'");
    }

    public String id() {
        return id;
    }

    public String name() {
        return name;
    }

    public String type() {
        return type;
    }

    public String dimension() {
        return dimension;
    }

    public String kind() {
        return kind;
    }

    public int minX() {
        return minX;
    }

    public int maxX() {
        return maxX;
    }

    public int minY() {
        return minY;
    }

    public int maxY() {
        return maxY;
    }

    public int minZ() {
        return minZ;
    }

    public int maxZ() {
        return maxZ;
    }

    public int chunkMinX() {
        return minX >> 4;
    }

    public int chunkMaxX() {
        return maxX >> 4;
    }

    public int chunkMinZ() {
        return minZ >> 4;
    }

    public int chunkMaxZ() {
        return maxZ >> 4;
    }

    public String signature() {
        return signature;
    }

    public boolean contains(BlockPos pos) {
        if (pos == null) return false;
        return contains(pos.getX(), pos.getY(), pos.getZ());
    }

    public boolean contains(int bx, int by, int bz) {
        if (by < minY || by > maxY) {
            return false;
        }
        return containsXZ(bx, bz);
    }

    /**
     * Exact doubled-integer point-in-polygon check for block center (bx + 0.5, bz + 0.5),
     * matching {@code advisor/src/regions.ts} 100% (inside OR on boundary).
     */
    public boolean containsXZ(int bx, int bz) {
        if (bx < minX || bx > maxX || bz < minZ || bz > maxZ) {
            return false;
        }
        if ("cuboid".equals(kind)) {
            return true;
        }
        if (useFastLong && Math.abs((long) bx) <= SAFE_FAST_COORD_LIMIT && Math.abs((long) bz) <= SAFE_FAST_COORD_LIMIT) {
            return containsXZFast(bx, bz);
        }
        return containsXZExact(bx, bz);
    }

    private boolean containsXZFast(int bx, int bz) {
        int n = vx.length;
        long px2 = 2L * bx + 1L;
        long pz2 = 2L * bz + 1L;

        // Boundary check first.
        for (int i = 0; i < n; i++) {
            int next = (i + 1) % n;
            long ax = 2L * vx[i];
            long az = 2L * vz[i];
            long bx2 = 2L * vx[next];
            long bz2 = 2L * vz[next];

            long cross = (px2 - ax) * (bz2 - az) - (pz2 - az) * (bx2 - ax);
            if (cross == 0L) {
                long segMinX = Math.min(ax, bx2);
                long segMaxX = Math.max(ax, bx2);
                long segMinZ = Math.min(az, bz2);
                long segMaxZ = Math.max(az, bz2);
                if (segMinX <= px2 && px2 <= segMaxX && segMinZ <= pz2 && pz2 <= segMaxZ) {
                    return true;
                }
            }
        }

        // Even-odd ray cast to +X.
        boolean inside = false;
        for (int i = 0; i < n; i++) {
            int next = (i + 1) % n;
            long ax = 2L * vx[i];
            long az = 2L * vz[i];
            long bx2 = 2L * vx[next];
            long bz2 = 2L * vz[next];

            if ((az > pz2) != (bz2 > pz2)) {
                long dy = bz2 - az;
                long lhs = (px2 - ax) * dy;
                long rhs = (pz2 - az) * (bx2 - ax);
                if (dy > 0L ? lhs < rhs : lhs > rhs) {
                    inside = !inside;
                }
            }
        }
        return inside;
    }

    private boolean containsXZExact(int bx, int bz) {
        int n = vx.length;
        BigInteger px2 = BigInteger.valueOf(bx).shiftLeft(1).add(BigInteger.ONE);
        BigInteger pz2 = BigInteger.valueOf(bz).shiftLeft(1).add(BigInteger.ONE);

        for (int i = 0; i < n; i++) {
            int next = (i + 1) % n;
            BigInteger ax = BigInteger.valueOf(vx[i]).shiftLeft(1);
            BigInteger az = BigInteger.valueOf(vz[i]).shiftLeft(1);
            BigInteger bx2 = BigInteger.valueOf(vx[next]).shiftLeft(1);
            BigInteger bz2 = BigInteger.valueOf(vz[next]).shiftLeft(1);

            BigInteger cross = px2.subtract(ax).multiply(bz2.subtract(az))
                    .subtract(pz2.subtract(az).multiply(bx2.subtract(ax)));
            if (cross.signum() == 0) {
                BigInteger segMinX = ax.min(bx2);
                BigInteger segMaxX = ax.max(bx2);
                BigInteger segMinZ = az.min(bz2);
                BigInteger segMaxZ = az.max(bz2);
                if (segMinX.compareTo(px2) <= 0 && px2.compareTo(segMaxX) <= 0
                        && segMinZ.compareTo(pz2) <= 0 && pz2.compareTo(segMaxZ) <= 0) {
                    return true;
                }
            }
        }

        boolean inside = false;
        for (int i = 0; i < n; i++) {
            int next = (i + 1) % n;
            BigInteger ax = BigInteger.valueOf(vx[i]).shiftLeft(1);
            BigInteger az = BigInteger.valueOf(vz[i]).shiftLeft(1);
            BigInteger bx2 = BigInteger.valueOf(vx[next]).shiftLeft(1);
            BigInteger bz2 = BigInteger.valueOf(vz[next]).shiftLeft(1);

            boolean aAbove = az.compareTo(pz2) > 0;
            boolean bAbove = bz2.compareTo(pz2) > 0;
            if (aAbove != bAbove) {
                BigInteger dy = bz2.subtract(az);
                BigInteger lhs = px2.subtract(ax).multiply(dy);
                BigInteger rhs = pz2.subtract(az).multiply(bx2.subtract(ax));
                int cmp = lhs.compareTo(rhs);
                if (dy.signum() > 0 ? cmp < 0 : cmp > 0) {
                    inside = !inside;
                }
            }
        }
        return inside;
    }

    /**
     * Exact 2D chunk footprint intersection in doubled-integer block-center space
     * {@code [32*cx + 1 .. 32*cx + 31] x [32*cz + 1 .. 32*cz + 31]}, matching {@link #containsXZ(int, int)}.
     * For polygons: returns true iff a doubled polygon vertex {@code (2*vx, 2*vz)} lies in that
     * closed rectangle, any of the 4 chunk corner blocks satisfies {@code containsXZ}, or any
     * doubled polygon edge intersects any of the 4 rectangle edges.
     */
    public boolean intersectsChunk(int cx, int cz) {
        long x0 = (long) cx << 4;
        long z0 = (long) cz << 4;

        if ("cuboid".equals(kind)) {
            return maxX >= x0 && minX <= x0 + 15L && maxZ >= z0 && minZ <= z0 + 15L;
        }

        long cx2Min = 32L * cx + 1L;
        long cx2Max = 32L * cx + 31L;
        long cz2Min = 32L * cz + 1L;
        long cz2Max = 32L * cz + 31L;

        if (2L * maxX < cx2Min || 2L * minX > cx2Max || 2L * maxZ < cz2Min || 2L * minZ > cz2Max) {
            return false;
        }

        int n = vx.length;
        // 1. Any doubled polygon vertex lies in [cx2Min..cx2Max] x [cz2Min..cz2Max].
        for (int i = 0; i < n; i++) {
            long x2 = 2L * vx[i];
            long z2 = 2L * vz[i];
            if (x2 >= cx2Min && x2 <= cx2Max && z2 >= cz2Min && z2 <= cz2Max) {
                return true;
            }
        }

        // 2. Any of the 4 chunk corner blocks satisfies containsXZ(bx, bz).
        int bx0 = (int) x0;
        int bx1 = bx0 + 15;
        int bz0 = (int) z0;
        int bz1 = bz0 + 15;
        if (containsXZ(bx0, bz0)
                || containsXZ(bx1, bz0)
                || containsXZ(bx1, bz1)
                || containsXZ(bx0, bz1)) {
            return true;
        }

        // 3. Any doubled polygon edge intersects any of the 4 edges of [cx2Min..cx2Max] x [cz2Min..cz2Max].
        for (int i = 0; i < n; i++) {
            int next = (i + 1) % n;
            long ax = 2L * vx[i];
            long az = 2L * vz[i];
            long bx = 2L * vx[next];
            long bz = 2L * vz[next];

            if (Math.max(ax, bx) < cx2Min || Math.min(ax, bx) > cx2Max
                    || Math.max(az, bz) < cz2Min || Math.min(az, bz) > cz2Max) {
                continue;
            }

            if (segmentsIntersect(ax, az, bx, bz, cx2Min, cz2Min, cx2Max, cz2Min)
                    || segmentsIntersect(ax, az, bx, bz, cx2Max, cz2Min, cx2Max, cz2Max)
                    || segmentsIntersect(ax, az, bx, bz, cx2Max, cz2Max, cx2Min, cz2Max)
                    || segmentsIntersect(ax, az, bx, bz, cx2Min, cz2Max, cx2Min, cz2Min)) {
                return true;
            }
        }

        return false;
    }

    private boolean segmentsIntersect(
            long ax, long az, long bx, long bz,
            long cx, long cz, long dx, long dz
    ) {
        if (useFastLong
                && Math.abs(cx) <= SAFE_FAST_COORD_LIMIT && Math.abs(dx) <= SAFE_FAST_COORD_LIMIT
                && Math.abs(cz) <= SAFE_FAST_COORD_LIMIT && Math.abs(dz) <= SAFE_FAST_COORD_LIMIT) {
            int o1 = orientFast(ax, az, bx, bz, cx, cz);
            int o2 = orientFast(ax, az, bx, bz, dx, dz);
            int o3 = orientFast(cx, cz, dx, dz, ax, az);
            int o4 = orientFast(cx, cz, dx, dz, bx, bz);
            if (((o1 > 0 && o2 < 0) || (o1 < 0 && o2 > 0))
                    && ((o3 > 0 && o4 < 0) || (o3 < 0 && o4 > 0))) {
                return true;
            }
            if (o1 == 0 && onSegment(ax, az, bx, bz, cx, cz)) return true;
            if (o2 == 0 && onSegment(ax, az, bx, bz, dx, dz)) return true;
            if (o3 == 0 && onSegment(cx, cz, dx, dz, ax, az)) return true;
            if (o4 == 0 && onSegment(cx, cz, dx, dz, bx, bz)) return true;
            return false;
        }

        int o1 = orientExact(ax, az, bx, bz, cx, cz);
        int o2 = orientExact(ax, az, bx, bz, dx, dz);
        int o3 = orientExact(cx, cz, dx, dz, ax, az);
        int o4 = orientExact(cx, cz, dx, dz, bx, bz);
        if (((o1 > 0 && o2 < 0) || (o1 < 0 && o2 > 0))
                && ((o3 > 0 && o4 < 0) || (o3 < 0 && o4 > 0))) {
            return true;
        }
        if (o1 == 0 && onSegment(ax, az, bx, bz, cx, cz)) return true;
        if (o2 == 0 && onSegment(ax, az, bx, bz, dx, dz)) return true;
        if (o3 == 0 && onSegment(cx, cz, dx, dz, ax, az)) return true;
        if (o4 == 0 && onSegment(cx, cz, dx, dz, bx, bz)) return true;
        return false;
    }

    private static int orientFast(long ax, long az, long bx, long bz, long cx, long cz) {
        long val = (bx - ax) * (cz - az) - (bz - az) * (cx - ax);
        return Long.compare(val, 0L);
    }

    private static int orientExact(long ax, long az, long bx, long bz, long cx, long cz) {
        BigInteger abx = BigInteger.valueOf(bx - ax);
        BigInteger abz = BigInteger.valueOf(bz - az);
        BigInteger acx = BigInteger.valueOf(cx - ax);
        BigInteger acz = BigInteger.valueOf(cz - az);
        return abx.multiply(acz).subtract(abz.multiply(acx)).signum();
    }

    private static boolean onSegment(long ax, long az, long bx, long bz, long px, long pz) {
        return Math.min(ax, bx) <= px && px <= Math.max(ax, bx)
                && Math.min(az, bz) <= pz && pz <= Math.max(az, bz);
    }

    public static String computeRegionsSignature(int regionsRevision, List<RegionGeometry> regions) {
        List<RegionGeometry> sorted = new ArrayList<>(regions);
        sorted.sort(Comparator.comparing(RegionGeometry::id).thenComparing(RegionGeometry::signature));
        StringBuilder sb = new StringBuilder();
        sb.append("rev=").append(regionsRevision);
        for (RegionGeometry r : sorted) {
            sb.append('|').append(r.signature());
        }
        try {
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            byte[] digest = md.digest(sb.toString().getBytes(StandardCharsets.UTF_8));
            StringBuilder hex = new StringBuilder(digest.length * 2 + 12);
            hex.append(regionsRevision).append(':');
            for (int i = 0; i < 16; i++) {
                hex.append(Character.forDigit((digest[i] >> 4) & 0xF, 16))
                        .append(Character.forDigit(digest[i] & 0xF, 16));
            }
            return hex.toString();
        } catch (Exception e) {
            return regionsRevision + ":" + Integer.toHexString(sb.toString().hashCode());
        }
    }

    private String buildSignature() {
        StringBuilder sb = new StringBuilder();
        sb.append(id).append('@').append(dimension).append(':').append(kind)
                .append(":y=").append(minY).append("..").append(maxY);
        if ("cuboid".equals(kind)) {
            sb.append(":x=").append(minX).append("..").append(maxX)
                    .append(":z=").append(minZ).append("..").append(maxZ);
        } else {
            sb.append(":v=");
            for (int i = 0; i < vx.length; i++) {
                if (i > 0) sb.append(';');
                sb.append(vx[i]).append(',').append(vz[i]);
            }
        }
        return sb.toString();
    }

    private static int requireInt(JsonObject obj, String key, String ctx) {
        if (obj == null || !obj.has(key) || obj.get(key).isJsonNull() || !obj.get(key).isJsonPrimitive()) {
            throw new IllegalArgumentException("missing integer '" + key + "' in " + ctx);
        }
        var prim = obj.get(key).getAsJsonPrimitive();
        if (!prim.isNumber()) {
            throw new IllegalArgumentException("property '" + key + "' must be an integer in " + ctx);
        }
        double d = prim.getAsDouble();
        if (!Double.isFinite(d) || Math.rint(d) != d) {
            throw new IllegalArgumentException("property '" + key + "' must be an integer in " + ctx);
        }
        return prim.getAsInt();
    }

    private static boolean isSafeFastRange(int minX, int maxX, int minZ, int maxZ) {
        return Math.abs((long) minX) <= SAFE_FAST_COORD_LIMIT
                && Math.abs((long) maxX) <= SAFE_FAST_COORD_LIMIT
                && Math.abs((long) minZ) <= SAFE_FAST_COORD_LIMIT
                && Math.abs((long) maxZ) <= SAFE_FAST_COORD_LIMIT;
    }
}
