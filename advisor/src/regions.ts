import { randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type {
  BlockPos3,
  DimensionBounds,
  RegionBoundsCuboid,
  RegionBoundsPolygon,
  RegionBoundsSummary,
  RegionEditInput,
  RegionEditResult,
  RegionGeometry,
  RegionListInput,
  RegionListItem,
  RegionListResult,
  RegionRecord,
  RegionType,
  RegionVertexXZ,
  UnmergedArchiveInfo,
  WaypointRecord,
  WorldIdentity,
  WorldRegionsArchive,
} from "./contracts.js";
import { AdvisorError } from "./errors.js";
import { computeWorkspaceId, normalizeWorkspacePath } from "./workspace.js";

export interface RegionStoreOptions {
  baseDir?: string;
}

const DEFAULT_DIMENSION_BOUNDS: Record<string, { minY: number; maxY: number }> = {
  "minecraft:overworld": { minY: -64, maxY: 319 },
  "minecraft:the_nether": { minY: 0, maxY: 255 },
  "minecraft:the_end": { minY: 0, maxY: 255 },
};

const REGION_TYPE_ALIASES: Record<string, RegionType> = {
  storage: "storage",
  仓储: "storage",
  仓储区: "storage",
  production: "production",
  产线: "production",
  机房: "production",
  生产: "production",
  workspace: "workspace",
  工作区: "workspace",
  custom: "custom",
  自定义: "custom",
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function resolveDefaultWorkspaceDir(): string {
  const envDir = process.env.MINEAGENT_WORKSPACE_DIR?.trim();
  return envDir && envDir.length > 0 ? envDir : join(homedir(), ".mineagent", "worlds");
}

export function floorCoord(value: unknown, fieldName: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new AdvisorError("INVALID_ARGUMENT", `${fieldName} must be a finite number.`);
  }
  return Math.floor(value);
}

export function normalizeRegionType(raw: unknown): RegionType {
  if (typeof raw !== "string") {
    throw new AdvisorError("INVALID_ARGUMENT", "Region type must be a string.");
  }
  const trimmed = raw.trim().toLowerCase();
  const mapped = REGION_TYPE_ALIASES[trimmed];
  if (!mapped) {
    throw new AdvisorError(
      "INVALID_ARGUMENT",
      `Invalid region type "${raw}". Expected storage/仓储, production/产线/机房, workspace/工作区, or custom/自定义.`
    );
  }
  return mapped;
}

export function normalizeDimension(raw: unknown, fieldName = "dimension"): string {
  if (typeof raw !== "string") {
    throw new AdvisorError("INVALID_ARGUMENT", `${fieldName} must be a non-empty string.`);
  }
  const trimmed = raw.trim();
  if (!trimmed || !/^[a-z0-9_.-]+:[a-z0-9_./-]+$/i.test(trimmed)) {
    throw new AdvisorError(
      "INVALID_ARGUMENT",
      `${fieldName} must be a single valid ResourceLocation-like dimension ID (e.g. "minecraft:overworld").`
    );
  }
  return trimmed;
}

export function normalizeHexColor(raw: unknown, fieldName = "color"): string {
  if (typeof raw !== "string" || !/^#[0-9a-fA-F]{6}$/.test(raw.trim())) {
    throw new AdvisorError("INVALID_ARGUMENT", `${fieldName} must be a #RRGGBB hex string.`);
  }
  return raw.trim().toUpperCase();
}

export function resolveDimensionBounds(
  dimension: string,
  knownDimensions?: DimensionBounds[]
): { minY: number; maxY: number } {
  const matched = knownDimensions?.find((d) => d.id === dimension);
  if (matched && Number.isInteger(matched.minY) && Number.isInteger(matched.maxY)) {
    return { minY: matched.minY, maxY: matched.maxY };
  }
  return DEFAULT_DIMENSION_BOUNDS[dimension] ?? { minY: -64, maxY: 319 };
}

function validateYRange(
  minY: number,
  maxY: number,
  dimBounds: { minY: number; maxY: number },
  dimension: string
): void {
  if (minY > maxY) {
    throw new AdvisorError(
      "INVALID_ARGUMENT",
      `minY (${minY}) must be less than or equal to maxY (${maxY}).`
    );
  }
  if (minY < dimBounds.minY || maxY > dimBounds.maxY) {
    throw new AdvisorError(
      "INVALID_ARGUMENT",
      `Y range [${minY}, ${maxY}] exceeds dimension "${dimension}" world height bounds [${dimBounds.minY}, ${dimBounds.maxY}].`,
      {
        reason: "out_of_world_height",
        dimension,
        minY,
        maxY,
        dimMinY: dimBounds.minY,
        dimMaxY: dimBounds.maxY,
      }
    );
  }
}

function cross2D(ax: number, az: number, bx: number, bz: number, cx: number, cz: number): bigint {
  const abx = BigInt(bx - ax);
  const abz = BigInt(bz - az);
  const acx = BigInt(cx - ax);
  const acz = BigInt(cz - az);
  return abx * acz - abz * acx;
}

function onSegment2D(ax: number, az: number, bx: number, bz: number, px: number, pz: number): boolean {
  return (
    Math.min(ax, bx) <= px &&
    px <= Math.max(ax, bx) &&
    Math.min(az, bz) <= pz &&
    pz <= Math.max(az, bz)
  );
}

function segmentsIntersect2D(
  a: RegionVertexXZ,
  b: RegionVertexXZ,
  c: RegionVertexXZ,
  d: RegionVertexXZ
): boolean {
  const o1 = cross2D(a.x, a.z, b.x, b.z, c.x, c.z);
  const o2 = cross2D(a.x, a.z, b.x, b.z, d.x, d.z);
  const o3 = cross2D(c.x, c.z, d.x, d.z, a.x, a.z);
  const o4 = cross2D(c.x, c.z, d.x, d.z, b.x, b.z);

  if (((o1 > 0n && o2 < 0n) || (o1 < 0n && o2 > 0n)) && ((o3 > 0n && o4 < 0n) || (o3 < 0n && o4 > 0n))) {
    return true;
  }
  if (o1 === 0n && onSegment2D(a.x, a.z, b.x, b.z, c.x, c.z)) return true;
  if (o2 === 0n && onSegment2D(a.x, a.z, b.x, b.z, d.x, d.z)) return true;
  if (o3 === 0n && onSegment2D(c.x, c.z, d.x, d.z, a.x, a.z)) return true;
  if (o4 === 0n && onSegment2D(c.x, c.z, d.x, d.z, b.x, b.z)) return true;
  return false;
}

export function buildCuboidGeometry(
  rawCornerA: unknown,
  rawCornerB: unknown,
  dimension: string,
  knownDimensions?: DimensionBounds[]
): RegionBoundsCuboid {
  if (!isPlainObject(rawCornerA) || !isPlainObject(rawCornerB)) {
    throw new AdvisorError(
      "INVALID_ARGUMENT",
      "cornerA and cornerB must be objects with { x, y, z } numeric coordinates."
    );
  }
  if (
    typeof rawCornerA.dimension === "string" &&
    rawCornerA.dimension.trim().length > 0 &&
    rawCornerA.dimension.trim() !== dimension
  ) {
    throw new AdvisorError("INVALID_ARGUMENT", "Cross-dimension cornerA is not allowed.", {
      reason: "cross_dimension_bounds",
    });
  }
  if (
    typeof rawCornerB.dimension === "string" &&
    rawCornerB.dimension.trim().length > 0 &&
    rawCornerB.dimension.trim() !== dimension
  ) {
    throw new AdvisorError("INVALID_ARGUMENT", "Cross-dimension cornerB is not allowed.", {
      reason: "cross_dimension_bounds",
    });
  }

  const ax = floorCoord(rawCornerA.x, "cornerA.x");
  const ay = floorCoord(rawCornerA.y, "cornerA.y");
  const az = floorCoord(rawCornerA.z, "cornerA.z");
  const bx = floorCoord(rawCornerB.x, "cornerB.x");
  const by = floorCoord(rawCornerB.y, "cornerB.y");
  const bz = floorCoord(rawCornerB.z, "cornerB.z");

  const minY = Math.min(ay, by);
  const maxY = Math.max(ay, by);
  const dimBounds = resolveDimensionBounds(dimension, knownDimensions);
  validateYRange(minY, maxY, dimBounds, dimension);

  return {
    kind: "cuboid",
    minX: Math.min(ax, bx),
    maxX: Math.max(ax, bx),
    minY,
    maxY,
    minZ: Math.min(az, bz),
    maxZ: Math.max(az, bz),
  };
}

type PolygonInvariantResult =
  | { ok: true; bbox: { minX: number; maxX: number; minZ: number; maxZ: number } }
  | {
      ok: false;
      reason: "polygon_too_few_vertices" | "self_intersecting_polygon" | "zero_area_polygon";
      message: string;
    };

function validatePolygonVerticesInvariants(
  vertices: readonly RegionVertexXZ[]
): PolygonInvariantResult {
  if (vertices.length < 3) {
    return {
      ok: false,
      reason: "polygon_too_few_vertices",
      message: "Polygon must have at least 3 distinct vertices.",
    };
  }

  const seenVertices = new Set<string>();
  for (const v of vertices) {
    const key = `${v.x},${v.z}`;
    if (seenVertices.has(key)) {
      return {
        ok: false,
        reason: "self_intersecting_polygon",
        message: `Polygon contains duplicate non-consecutive vertex (${v.x}, ${v.z}).`,
      };
    }
    seenVertices.add(key);
  }

  const n = vertices.length;
  let area2 = 0n;
  let minX = Infinity;
  let maxX = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;

  for (let i = 0; i < n; i += 1) {
    const curr = vertices[i]!;
    const next = vertices[(i + 1) % n]!;
    area2 += BigInt(curr.x) * BigInt(next.z) - BigInt(next.x) * BigInt(curr.z);
    if (curr.x < minX) minX = curr.x;
    if (curr.x > maxX) maxX = curr.x;
    if (curr.z < minZ) minZ = curr.z;
    if (curr.z > maxZ) maxZ = curr.z;
  }

  if (area2 === 0n) {
    return {
      ok: false,
      reason: "zero_area_polygon",
      message: "Polygon has zero area.",
    };
  }

  // Check all edge pairs for collinear 180-deg foldbacks (adjacent) and intersections (non-adjacent).
  for (let i = 0; i < n; i += 1) {
    const a = vertices[i]!;
    const b = vertices[(i + 1) % n]!;
    for (let j = i + 1; j < n; j += 1) {
      const c = vertices[j]!;
      const d = vertices[(j + 1) % n]!;

      const isAdjacent = j === i + 1 || (i === 0 && j === n - 1);
      if (isAdjacent) {
        // Shared vertex S and adjacent endpoints P, Q.
        const shared = j === i + 1 ? b : a;
        const p = j === i + 1 ? a : b;
        const q = j === i + 1 ? d : c;
        const ux = BigInt(p.x - shared.x);
        const uz = BigInt(p.z - shared.z);
        const vx = BigInt(q.x - shared.x);
        const vz = BigInt(q.z - shared.z);
        const cross = ux * vz - uz * vx;
        const dot = ux * vx + uz * vz;
        if (cross === 0n && dot > 0n) {
          return {
            ok: false,
            reason: "self_intersecting_polygon",
            message: "Polygon has collinear overlapping adjacent edges (180-degree foldback).",
          };
        }
        continue;
      }

      if (segmentsIntersect2D(a, b, c, d)) {
        return {
          ok: false,
          reason: "self_intersecting_polygon",
          message: "Polygon edges intersect or touch non-adjacently.",
        };
      }
    }
  }

  return {
    ok: true,
    bbox: { minX, maxX, minZ, maxZ },
  };
}

export function buildPolygonGeometry(
  rawVertices: unknown,
  rawMinY: unknown,
  rawMaxY: unknown,
  dimension: string,
  knownDimensions?: DimensionBounds[]
): RegionBoundsPolygon {
  if (!Array.isArray(rawVertices)) {
    throw new AdvisorError("INVALID_ARGUMENT", "vertices must be an array of { x, z } coordinates.");
  }

  const minY = floorCoord(rawMinY, "minY");
  const maxY = floorCoord(rawMaxY, "maxY");
  const dimBounds = resolveDimensionBounds(dimension, knownDimensions);
  validateYRange(minY, maxY, dimBounds, dimension);

  const collapsed: RegionVertexXZ[] = [];
  for (let i = 0; i < rawVertices.length; i += 1) {
    const item = rawVertices[i];
    if (!isPlainObject(item)) {
      throw new AdvisorError("INVALID_ARGUMENT", `vertices[${i}] must be an object with { x, z }.`);
    }
    if (
      typeof item.dimension === "string" &&
      item.dimension.trim().length > 0 &&
      item.dimension.trim() !== dimension
    ) {
      throw new AdvisorError("INVALID_ARGUMENT", `Cross-dimension vertex at vertices[${i}] is not allowed.`, {
        reason: "cross_dimension_bounds",
      });
    }
    const x = floorCoord(item.x, `vertices[${i}].x`);
    const z = floorCoord(item.z, `vertices[${i}].z`);
    const prev = collapsed[collapsed.length - 1];
    if (!prev || prev.x !== x || prev.z !== z) {
      collapsed.push({ x, z });
    }
  }

  if (
    collapsed.length > 1 &&
    collapsed[0]!.x === collapsed[collapsed.length - 1]!.x &&
    collapsed[0]!.z === collapsed[collapsed.length - 1]!.z
  ) {
    collapsed.pop();
  }

  if (collapsed.length < 3) {
    throw new AdvisorError(
      "INVALID_ARGUMENT",
      "Polygon must have at least 3 distinct vertices after collapsing consecutive duplicates.",
      { reason: "polygon_too_few_vertices" }
    );
  }

  const inv = validatePolygonVerticesInvariants(collapsed);
  if (!inv.ok) {
    throw new AdvisorError("INVALID_ARGUMENT", inv.message, { reason: inv.reason });
  }

  return {
    kind: "polygon",
    vertices: collapsed,
    minY,
    maxY,
    bbox: inv.bbox,
  };
}

/**
 * Exact doubled-integer point-in-polygon check for block center (bx + 0.5, bz + 0.5).
 * Returns true if block center lies strictly inside OR on the polygon boundary.
 */
export function isBlockInPolygonXZ(vertices: readonly RegionVertexXZ[], bx: number, bz: number): boolean {
  const n = vertices.length;
  if (n < 3) return false;

  const px2 = BigInt(bx) * 2n + 1n;
  const pz2 = BigInt(bz) * 2n + 1n;

  // Boundary check first.
  for (let i = 0; i < n; i += 1) {
    const a = vertices[i]!;
    const b = vertices[(i + 1) % n]!;
    const ax = BigInt(a.x) * 2n;
    const az = BigInt(a.z) * 2n;
    const bx2 = BigInt(b.x) * 2n;
    const bz2 = BigInt(b.z) * 2n;

    const cross = (px2 - ax) * (bz2 - az) - (pz2 - az) * (bx2 - ax);
    if (cross === 0n) {
      const minX = ax < bx2 ? ax : bx2;
      const maxX = ax > bx2 ? ax : bx2;
      const minZ = az < bz2 ? az : bz2;
      const maxZ = az > bz2 ? az : bz2;
      if (minX <= px2 && px2 <= maxX && minZ <= pz2 && pz2 <= maxZ) {
        return true;
      }
    }
  }

  // Even-odd ray cast to +X.
  let inside = false;
  for (let i = 0; i < n; i += 1) {
    const a = vertices[i]!;
    const b = vertices[(i + 1) % n]!;
    const ax = BigInt(a.x) * 2n;
    const az = BigInt(a.z) * 2n;
    const bx2 = BigInt(b.x) * 2n;
    const bz2 = BigInt(b.z) * 2n;

    if ((az > pz2) !== (bz2 > pz2)) {
      const dy = bz2 - az;
      const lhs = (px2 - ax) * dy;
      const rhs = (pz2 - az) * (bx2 - ax);
      if (dy > 0n ? lhs < rhs : lhs > rhs) {
        inside = !inside;
      }
    }
  }

  return inside;
}

export function isBlockInGeometry(geometry: RegionGeometry, pos: BlockPos3): boolean {
  const bx = Math.floor(pos.x);
  const by = Math.floor(pos.y);
  const bz = Math.floor(pos.z);

  if (by < geometry.minY || by > geometry.maxY) {
    return false;
  }

  if (geometry.kind === "cuboid") {
    return (
      bx >= geometry.minX &&
      bx <= geometry.maxX &&
      bz >= geometry.minZ &&
      bz <= geometry.maxZ
    );
  }

  if (
    bx < geometry.bbox.minX ||
    bx > geometry.bbox.maxX ||
    bz < geometry.bbox.minZ ||
    bz > geometry.bbox.maxZ
  ) {
    return false;
  }
  return isBlockInPolygonXZ(geometry.vertices, bx, bz);
}

export function summarizeGeometryBounds(dimension: string, geometry: RegionGeometry): RegionBoundsSummary {
  if (geometry.kind === "cuboid") {
    return {
      dimension,
      minX: geometry.minX,
      maxX: geometry.maxX,
      minY: geometry.minY,
      maxY: geometry.maxY,
      minZ: geometry.minZ,
      maxZ: geometry.maxZ,
    };
  }
  return {
    dimension,
    minX: geometry.bbox.minX,
    maxX: geometry.bbox.maxX,
    minY: geometry.minY,
    maxY: geometry.maxY,
    minZ: geometry.bbox.minZ,
    maxZ: geometry.bbox.maxZ,
  };
}

function validateIdSlug(raw: unknown, fieldName = "id"): string {
  if (typeof raw !== "string") {
    throw new AdvisorError("INVALID_ARGUMENT", `${fieldName} must be a non-empty string.`);
  }
  const trimmed = raw.trim();
  if (!trimmed || !/^[a-zA-Z0-9_.-]+$/.test(trimmed)) {
    throw new AdvisorError(
      "INVALID_ARGUMENT",
      `${fieldName} must be a non-empty slug matching [a-zA-Z0-9_.-]+.`
    );
  }
  return trimmed;
}

function validateArchiveSchema(parsed: unknown, filePath: string): WorldRegionsArchive {
  const fail = (parseError: string): never => {
    throw new AdvisorError(
      "CORRUPT_DATA",
      `Regions archive at "${filePath}" is corrupt: ${parseError}`,
      {
        reason: "corrupt_regions_file",
        filePath,
        parseError,
        preservedOriginal: true,
        recoveryHint:
          'Inspect or restore regions.json manually, or run region_edit with target="archive", action="reset_archive", confirmReset=true, expectedRevision=0 to initialize a clean archive.',
      }
    );
  };

  if (!isPlainObject(parsed)) return fail("Archive root must be a JSON object.");
  const obj = parsed as Record<string, unknown>;
  if (obj.schemaVersion !== 1) return fail(`Unsupported or missing schemaVersion (${String(obj.schemaVersion)}).`);
  if (typeof obj.worldId !== "string" || obj.worldId.trim().length === 0) return fail("Missing valid worldId.");
  if (typeof obj.instancePath !== "string") return fail("Missing instancePath.");
  if (typeof obj.savePath !== "string") return fail("Missing savePath.");
  if (typeof obj.displayName !== "string") return fail("Missing displayName.");
  if (typeof obj.revision !== "number" || !Number.isInteger(obj.revision) || obj.revision < 0) {
    return fail("revision must be a non-negative integer.");
  }
  if (!Array.isArray(obj.regions)) return fail("regions must be an array.");
  if (!Array.isArray(obj.waypoints)) return fail("waypoints must be an array.");

  for (let i = 0; i < obj.regions.length; i += 1) {
    const r = obj.regions[i];
    if (!isPlainObject(r)) return fail(`regions[${i}] must be an object.`);
    const rec = r as Record<string, unknown>;
    if (typeof rec.id !== "string" || !rec.id.trim()) return fail(`regions[${i}].id is invalid.`);
    if (typeof rec.name !== "string" || !rec.name.trim()) return fail(`regions[${i}].name is invalid.`);
    if (rec.type !== "storage" && rec.type !== "production" && rec.type !== "workspace" && rec.type !== "custom") {
      return fail(`regions[${i}].type is invalid.`);
    }
    if (typeof rec.dimension !== "string" || !rec.dimension.trim()) return fail(`regions[${i}].dimension is invalid.`);
    if (!isPlainObject(rec.geometry)) return fail(`regions[${i}].geometry is invalid.`);
    const geom = rec.geometry as Record<string, unknown>;
    if (geom.kind === "cuboid") {
      for (const k of ["minX", "maxX", "minY", "maxY", "minZ", "maxZ"]) {
        if (typeof geom[k] !== "number" || !Number.isInteger(geom[k])) {
          return fail(`regions[${i}].geometry.${k} must be an integer.`);
        }
      }
      if ((geom.minX as number) > (geom.maxX as number) || (geom.minY as number) > (geom.maxY as number) || (geom.minZ as number) > (geom.maxZ as number)) {
        return fail(`regions[${i}].geometry cuboid min/max bounds are inverted.`);
      }
    } else if (geom.kind === "polygon") {
      if (!Array.isArray(geom.vertices) || geom.vertices.length < 3) {
        return fail(`regions[${i}].geometry.vertices must have at least 3 vertices.`);
      }
      if (typeof geom.minY !== "number" || !Number.isInteger(geom.minY) || typeof geom.maxY !== "number" || !Number.isInteger(geom.maxY)) {
        return fail(`regions[${i}].geometry.minY/maxY must be integers.`);
      }
      if ((geom.minY as number) > (geom.maxY as number)) {
        return fail(`regions[${i}].geometry minY > maxY.`);
      }
      const parsedVertices: RegionVertexXZ[] = [];
      for (const v of geom.vertices) {
        if (!isPlainObject(v) || typeof v.x !== "number" || !Number.isInteger(v.x) || typeof v.z !== "number" || !Number.isInteger(v.z)) {
          return fail(`regions[${i}].geometry.vertices contains invalid vertex.`);
        }
        parsedVertices.push({ x: v.x, z: v.z });
      }
      const inv = validatePolygonVerticesInvariants(parsedVertices);
      if (!inv.ok) {
        return fail(`regions[${i}].geometry polygon is invalid: ${inv.message}`);
      }
      if (!isPlainObject(geom.bbox)) return fail(`regions[${i}].geometry.bbox is missing.`);
      const bbox = geom.bbox as Record<string, unknown>;
      for (const k of ["minX", "maxX", "minZ", "maxZ"]) {
        if (typeof bbox[k] !== "number" || !Number.isInteger(bbox[k])) {
          return fail(`regions[${i}].geometry.bbox.${k} must be an integer.`);
        }
      }
      if ((bbox.minX as number) > (bbox.maxX as number) || (bbox.minZ as number) > (bbox.maxZ as number)) {
        return fail(`regions[${i}].geometry.bbox min/max bounds are inverted.`);
      }
      if (
        bbox.minX !== inv.bbox.minX ||
        bbox.maxX !== inv.bbox.maxX ||
        bbox.minZ !== inv.bbox.minZ ||
        bbox.maxZ !== inv.bbox.maxZ
      ) {
        return fail(
          `regions[${i}].geometry.bbox (${bbox.minX}..${bbox.maxX}, ${bbox.minZ}..${bbox.maxZ}) does not match vertices bounds (${inv.bbox.minX}..${inv.bbox.maxX}, ${inv.bbox.minZ}..${inv.bbox.maxZ}).`
        );
      }
    } else {
      return fail(`regions[${i}].geometry.kind is invalid.`);
    }
  }

  for (let i = 0; i < obj.waypoints.length; i += 1) {
    const w = obj.waypoints[i];
    if (!isPlainObject(w)) return fail(`waypoints[${i}] must be an object.`);
    const wp = w as Record<string, unknown>;
    if (typeof wp.id !== "string" || !wp.id.trim()) return fail(`waypoints[${i}].id is invalid.`);
    if (typeof wp.name !== "string" || !wp.name.trim()) return fail(`waypoints[${i}].name is invalid.`);
    if (typeof wp.dimension !== "string" || !wp.dimension.trim()) return fail(`waypoints[${i}].dimension is invalid.`);
    if (!isPlainObject(wp.position)) return fail(`waypoints[${i}].position is invalid.`);
    const pos = wp.position as Record<string, unknown>;
    if (
      typeof pos.x !== "number" || !Number.isInteger(pos.x) ||
      typeof pos.y !== "number" || !Number.isInteger(pos.y) ||
      typeof pos.z !== "number" || !Number.isInteger(pos.z)
    ) {
      return fail(`waypoints[${i}].position must have integer x, y, z.`);
    }
  }

  return obj as unknown as WorldRegionsArchive;
}

export class RegionStore {
  private readonly baseDir: string;
  private readonly locks = new Map<string, Promise<unknown>>();

  constructor(options?: RegionStoreOptions) {
    this.baseDir = options?.baseDir?.trim() || resolveDefaultWorkspaceDir();
  }

  getBaseDir(): string {
    return this.baseDir;
  }

  getArchivePath(world: WorldIdentity): string {
    return join(this.baseDir, computeWorkspaceId(world), "regions.json");
  }

  private getArchivePathByWorldId(worldId: string): string {
    return join(this.baseDir, worldId, "regions.json");
  }

  private async withLock<T>(lockKey: string, fn: () => Promise<T> | T): Promise<T> {
    const prev = this.locks.get(lockKey) ?? Promise.resolve();
    const run = prev.then(
      () => fn(),
      () => fn()
    );
    this.locks.set(lockKey, run);
    try {
      return await run;
    } finally {
      if (this.locks.get(lockKey) === run) {
        this.locks.delete(lockKey);
      }
    }
  }

  private readArchiveFile(filePath: string): WorldRegionsArchive | null {
    if (!existsSync(filePath)) {
      return null;
    }
    let rawText: string;
    try {
      rawText = readFileSync(filePath, "utf8");
    } catch (err) {
      throw new AdvisorError(
        "CORRUPT_DATA",
        `Failed to read regions archive at "${filePath}": ${err instanceof Error ? err.message : String(err)}`,
        {
          reason: "corrupt_regions_file",
          filePath,
          parseError: err instanceof Error ? err.message : String(err),
          preservedOriginal: true,
          recoveryHint:
            'Inspect permissions/contents of regions.json, or run region_edit with target="archive", action="reset_archive", confirmReset=true, expectedRevision=0.',
        }
      );
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch (err) {
      throw new AdvisorError(
        "CORRUPT_DATA",
        `Regions archive at "${filePath}" contains invalid JSON.`,
        {
          reason: "corrupt_regions_file",
          filePath,
          parseError: err instanceof Error ? err.message : String(err),
          preservedOriginal: true,
          recoveryHint:
            'Repair regions.json manually, or run region_edit with target="archive", action="reset_archive", confirmReset=true, expectedRevision=0.',
        }
      );
    }

    return validateArchiveSchema(parsed, filePath);
  }

  private atomicWriteArchive(filePath: string, archive: WorldRegionsArchive): void {
    const dir = dirname(filePath);
    mkdirSync(dir, { recursive: true });
    const tmpPath = join(dir, `regions.json.tmp-${process.pid}-${randomUUID().slice(0, 8)}`);
    let fd: number | null = null;
    try {
      const content = JSON.stringify(archive, null, 2) + "\n";
      fd = openSync(tmpPath, "w");
      writeSync(fd, content, 0, "utf8");
      fsyncSync(fd);
      closeSync(fd);
      fd = null;
      renameSync(tmpPath, filePath);
    } catch (err) {
      if (fd !== null) {
        try {
          closeSync(fd);
        } catch {
          // ignore close errors
        }
      }
      if (existsSync(tmpPath)) {
        try {
          unlinkSync(tmpPath);
        } catch {
          // ignore cleanup errors
        }
      }
      throw err;
    }
  }

  private scanMatchingSiblings(
    world: WorldIdentity,
    activeWorldId: string,
    includeDisplayNameMatch: boolean
  ): UnmergedArchiveInfo[] {
    if (!existsSync(this.baseDir)) {
      return [];
    }
    const normInstance = normalizeWorkspacePath(world.instancePath);
    const normSave = normalizeWorkspacePath(world.savePath);
    const matches: UnmergedArchiveInfo[] = [];

    let entries: string[];
    try {
      entries = readdirSync(this.baseDir);
    } catch {
      return [];
    }

    for (const entry of entries) {
      if (entry === activeWorldId) continue;
      const candidatePath = join(this.baseDir, entry, "regions.json");
      if (!existsSync(candidatePath)) continue;
      try {
        const raw = JSON.parse(readFileSync(candidatePath, "utf8")) as unknown;
        const archive = validateArchiveSchema(raw, candidatePath);
        const samePath =
          normalizeWorkspacePath(archive.instancePath) === normInstance &&
          normalizeWorkspacePath(archive.savePath) === normSave;
        const sameName = includeDisplayNameMatch && archive.displayName === world.displayName;
        if (samePath || sameName) {
          matches.push({
            worldId: archive.worldId,
            displayName: archive.displayName,
            instancePath: archive.instancePath,
            savePath: archive.savePath,
            ...(archive.saveFingerprint ? { saveFingerprint: archive.saveFingerprint } : {}),
            revision: archive.revision,
            regionCount: archive.regions.length,
            waypointCount: archive.waypoints.length,
          });
        }
      } catch {
        // Safely skip corrupt or unreadable sibling archives during discovery.
      }
    }

    matches.sort((a, b) => a.worldId.localeCompare(b.worldId));
    return matches;
  }

  list(world: WorldIdentity, input: RegionListInput = {}): RegionListResult {
    const activeWorldId = computeWorkspaceId(world);
    const filePath = this.getArchivePath(world);
    const archive = this.readArchiveFile(filePath);

    const kind = input.kind ?? "all";
    if (kind !== "all" && kind !== "regions" && kind !== "waypoints") {
      throw new AdvisorError("INVALID_ARGUMENT", `Invalid kind "${String(kind)}". Expected "all", "regions", or "waypoints".`);
    }
    const nameFilter = input.name !== undefined ? input.name.trim().toLowerCase() : undefined;
    if (input.name !== undefined && !nameFilter) {
      throw new AdvisorError("INVALID_ARGUMENT", "name filter must be a non-empty string.");
    }
    const typeFilter = input.type !== undefined ? normalizeRegionType(input.type) : undefined;
    const dimFilter = input.dimension !== undefined ? normalizeDimension(input.dimension) : undefined;

    let fingerprintMismatch = false;
    let unmergedMatchingArchives: UnmergedArchiveInfo[] = [];

    if (!archive) {
      unmergedMatchingArchives = this.scanMatchingSiblings(world, activeWorldId, true);
      if (unmergedMatchingArchives.length > 0) {
        fingerprintMismatch = true;
      }
      return {
        worldId: activeWorldId,
        revision: 0,
        fingerprintMismatch,
        regions: [],
        waypoints: [],
        ambiguousNames: [],
        ...(unmergedMatchingArchives.length > 0 ? { unmergedMatchingArchives } : {}),
      };
    }

    const worldIdMismatch = archive.worldId !== activeWorldId;
    const fpMismatch = Boolean(
      archive.saveFingerprint &&
        world.saveFingerprint &&
        archive.saveFingerprint !== world.saveFingerprint
    );
    if (worldIdMismatch || fpMismatch) {
      fingerprintMismatch = true;
    }
    unmergedMatchingArchives = this.scanMatchingSiblings(world, activeWorldId, true);

    // Count duplicate names across all stored regions in this archive.
    const nameCounts = new Map<string, number>();
    for (const r of archive.regions) {
      nameCounts.set(r.name, (nameCounts.get(r.name) ?? 0) + 1);
    }

    let regions: RegionListItem[] =
      kind === "waypoints"
        ? []
        : archive.regions
            .filter((r) => {
              if (nameFilter && !r.name.toLowerCase().includes(nameFilter)) return false;
              if (typeFilter && r.type !== typeFilter) return false;
              if (dimFilter && r.dimension !== dimFilter) return false;
              return true;
            })
            .map((r) => ({
              ...structuredClone(r),
              duplicateNameCount: nameCounts.get(r.name) ?? 1,
              boundsSummary: summarizeGeometryBounds(r.dimension, r.geometry),
            }));

    let waypoints: WaypointRecord[] =
      kind === "regions"
        ? []
        : archive.waypoints
            .filter((w) => {
              if (nameFilter && !w.name.toLowerCase().includes(nameFilter)) return false;
              if (dimFilter && w.dimension !== dimFilter) return false;
              return true;
            })
            .map((w) => structuredClone(w));

    const ambiguousSet = new Set<string>();
    for (const r of regions) {
      if (r.duplicateNameCount > 1) {
        ambiguousSet.add(r.name);
      }
    }
    const wpNameCounts = new Map<string, number>();
    for (const w of archive.waypoints) {
      wpNameCounts.set(w.name, (wpNameCounts.get(w.name) ?? 0) + 1);
    }
    for (const w of waypoints) {
      if ((wpNameCounts.get(w.name) ?? 1) > 1) {
        ambiguousSet.add(w.name);
      }
    }

    return {
      worldId: activeWorldId,
      revision: archive.revision,
      fingerprintMismatch,
      regions,
      waypoints,
      ambiguousNames: [...ambiguousSet].sort((a, b) => a.localeCompare(b)),
      ...(unmergedMatchingArchives.length > 0 ? { unmergedMatchingArchives } : {}),
    };
  }

  async edit(
    world: WorldIdentity,
    input: RegionEditInput,
    knownDimensions?: DimensionBounds[]
  ): Promise<RegionEditResult> {
    if (
      typeof input.expectedRevision !== "number" ||
      !Number.isInteger(input.expectedRevision) ||
      input.expectedRevision < 0
    ) {
      throw new AdvisorError(
        "INVALID_ARGUMENT",
        "expectedRevision must be a non-negative integer."
      );
    }
    if (input.target !== "region" && input.target !== "waypoint" && input.target !== "archive") {
      throw new AdvisorError(
        "INVALID_ARGUMENT",
        'target must be "region", "waypoint", or "archive".'
      );
    }

    const activeWorldId = computeWorkspaceId(world);
    const filePath = this.getArchivePath(world);

    return this.withLock(filePath, () => {
      const now = new Date().toISOString();

      if (input.target === "archive") {
        if (input.action === "confirm_fingerprint") {
          if (input.confirmFingerprintChange !== true) {
            throw new AdvisorError(
              "INVALID_ARGUMENT",
              "confirmFingerprintChange must be true when action is confirm_fingerprint."
            );
          }

          if (input.sourceWorldId !== undefined) {
            const sourceWorldId = validateIdSlug(input.sourceWorldId, "sourceWorldId");
            const sourcePath = this.getArchivePathByWorldId(sourceWorldId);
            if (!existsSync(sourcePath)) {
              throw new AdvisorError(
                "NOT_FOUND",
                `Sibling archive for sourceWorldId "${sourceWorldId}" was not found.`,
                { sourceWorldId, filePath: sourcePath }
              );
            }
            const sourceArchive = this.readArchiveFile(sourcePath)!;
            if (input.expectedRevision !== sourceArchive.revision) {
              throw new AdvisorError(
                "CONFLICT",
                `Revision conflict on source archive "${sourceWorldId}": expected ${input.expectedRevision}, current is ${sourceArchive.revision}.`,
                {
                  reason: "revision_conflict",
                  expectedRevision: input.expectedRevision,
                  currentRevision: sourceArchive.revision,
                  worldId: sourceWorldId,
                }
              );
            }
            const adopted: WorldRegionsArchive = {
              schemaVersion: 1,
              worldId: activeWorldId,
              instancePath: world.instancePath,
              savePath: world.savePath,
              displayName: world.displayName,
              ...(world.saveFingerprint ? { saveFingerprint: world.saveFingerprint } : {}),
              revision: input.expectedRevision + 1,
              updatedAt: now,
              regions: structuredClone(sourceArchive.regions),
              waypoints: structuredClone(sourceArchive.waypoints),
            };
            this.atomicWriteArchive(filePath, adopted);
            return {
              revision: adopted.revision,
              action: "confirm_fingerprint",
              target: "archive",
              invalidatedScanCursors: true,
            };
          }

          const existing = this.readArchiveFile(filePath);
          if (!existing) {
            throw new AdvisorError(
              "NOT_FOUND",
              `No regions archive exists for active worldId "${activeWorldId}". Pass sourceWorldId from unmergedMatchingArchives to adopt a sibling archive.`,
              { worldId: activeWorldId, filePath }
            );
          }
          if (input.expectedRevision !== existing.revision) {
            throw new AdvisorError(
              "CONFLICT",
              `Revision conflict: expected ${input.expectedRevision}, current is ${existing.revision}.`,
              {
                reason: "revision_conflict",
                expectedRevision: input.expectedRevision,
                currentRevision: existing.revision,
                worldId: activeWorldId,
              }
            );
          }
          const updated: WorldRegionsArchive = {
            ...structuredClone(existing),
            worldId: activeWorldId,
            instancePath: world.instancePath,
            savePath: world.savePath,
            displayName: world.displayName,
            ...(world.saveFingerprint ? { saveFingerprint: world.saveFingerprint } : {}),
            revision: existing.revision + 1,
            updatedAt: now,
          };
          if (!world.saveFingerprint) {
            delete updated.saveFingerprint;
          }
          this.atomicWriteArchive(filePath, updated);
          return {
            revision: updated.revision,
            action: "confirm_fingerprint",
            target: "archive",
            invalidatedScanCursors: true,
          };
        }

        if (input.action === "reset_archive") {
          if (input.confirmReset !== true) {
            throw new AdvisorError(
              "INVALID_ARGUMENT",
              "confirmReset must be true when action is reset_archive."
            );
          }
          let currentRevision = 0;
          if (existsSync(filePath)) {
            try {
              const existing = this.readArchiveFile(filePath);
              currentRevision = existing?.revision ?? 0;
              if (input.expectedRevision !== currentRevision) {
                throw new AdvisorError(
                  "CONFLICT",
                  `Revision conflict: expected ${input.expectedRevision}, current is ${currentRevision}.`,
                  {
                    reason: "revision_conflict",
                    expectedRevision: input.expectedRevision,
                    currentRevision,
                    worldId: activeWorldId,
                  }
                );
              }
            } catch (err) {
              // Allow resetting a corrupt file when expectedRevision === 0.
              if (err instanceof AdvisorError && err.code === "CORRUPT_DATA") {
                if (input.expectedRevision !== 0) {
                  throw new AdvisorError(
                    "CONFLICT",
                    `Revision conflict resetting corrupt archive: pass expectedRevision=0.`,
                    {
                      reason: "revision_conflict",
                      expectedRevision: input.expectedRevision,
                      currentRevision: 0,
                      worldId: activeWorldId,
                    }
                  );
                }
                currentRevision = 0;
              } else {
                throw err;
              }
            }
          } else if (input.expectedRevision !== 0) {
            throw new AdvisorError(
              "CONFLICT",
              `Revision conflict: expected ${input.expectedRevision}, current is 0.`,
              {
                reason: "revision_conflict",
                expectedRevision: input.expectedRevision,
                currentRevision: 0,
                worldId: activeWorldId,
              }
            );
          }

          const clean: WorldRegionsArchive = {
            schemaVersion: 1,
            worldId: activeWorldId,
            instancePath: world.instancePath,
            savePath: world.savePath,
            displayName: world.displayName,
            ...(world.saveFingerprint ? { saveFingerprint: world.saveFingerprint } : {}),
            revision: currentRevision + 1,
            updatedAt: now,
            regions: [],
            waypoints: [],
          };
          this.atomicWriteArchive(filePath, clean);
          return {
            revision: clean.revision,
            action: "reset_archive",
            target: "archive",
            invalidatedScanCursors: true,
          };
        }

        throw new AdvisorError(
          "INVALID_ARGUMENT",
          `Invalid action "${String(input.action)}" for target="archive". Expected "confirm_fingerprint" or "reset_archive".`
        );
      }

      if (input.action !== "create" && input.action !== "update" && input.action !== "delete") {
        throw new AdvisorError(
          "INVALID_ARGUMENT",
          `Invalid action "${String(input.action)}" for target="${input.target}". Expected "create", "update", or "delete".`
        );
      }

      const existing = this.readArchiveFile(filePath);
      if (existing) {
        if (existing.worldId !== activeWorldId) {
          throw new AdvisorError(
            "CONFLICT",
            `Archive worldId "${existing.worldId}" does not match active worldId "${activeWorldId}".`,
            {
              reason: "world_id_mismatch",
              worldId: activeWorldId,
              archiveWorldId: existing.worldId,
              filePath,
            }
          );
        }
        if (
          existing.saveFingerprint &&
          world.saveFingerprint &&
          existing.saveFingerprint !== world.saveFingerprint
        ) {
          throw new AdvisorError(
            "CONFLICT",
            "Save fingerprint changed; confirm adoption or reset archive before mutating regions.",
            {
              reason: "save_fingerprint_mismatch",
              worldId: activeWorldId,
              existingFingerprint: existing.saveFingerprint,
              currentFingerprint: world.saveFingerprint,
              filePath,
            }
          );
        }
      } else {
        const samePathSiblings = this.scanMatchingSiblings(world, activeWorldId, false);
        if (samePathSiblings.length > 0) {
          const sib = samePathSiblings[0]!;
          throw new AdvisorError(
            "CONFLICT",
            "Save fingerprint changed for the same instance/save path; confirm adoption or reset archive before mutating regions.",
            {
              reason: "save_fingerprint_mismatch",
              worldId: activeWorldId,
              sourceWorldId: sib.worldId,
              existingFingerprint: sib.saveFingerprint,
              currentFingerprint: world.saveFingerprint,
              filePath,
            }
          );
        }
      }

      const currentRevision = existing?.revision ?? 0;
      if (input.expectedRevision !== currentRevision) {
        throw new AdvisorError(
          "CONFLICT",
          `Revision conflict: expected ${input.expectedRevision}, current is ${currentRevision}.`,
          {
            reason: "revision_conflict",
            expectedRevision: input.expectedRevision,
            currentRevision,
            worldId: activeWorldId,
          }
        );
      }

      const archive: WorldRegionsArchive = existing
        ? structuredClone(existing)
        : {
            schemaVersion: 1,
            worldId: activeWorldId,
            instancePath: world.instancePath,
            savePath: world.savePath,
            displayName: world.displayName,
            ...(world.saveFingerprint ? { saveFingerprint: world.saveFingerprint } : {}),
            revision: 0,
            updatedAt: now,
            regions: [],
            waypoints: [],
          };

      if (input.target === "region") {
        if (input.action === "create") {
          if (typeof input.name !== "string" || input.name.trim().length === 0) {
            throw new AdvisorError("INVALID_ARGUMENT", "Region name must be a non-empty string.");
          }
          const name = input.name.trim();
          const type = normalizeRegionType(input.type ?? "custom");
          const dimension = normalizeDimension(input.dimension);
          const id =
            input.id !== undefined
              ? validateIdSlug(input.id)
              : `reg_${randomUUID().replaceAll("-", "").slice(0, 8)}`;

          if (archive.regions.some((r) => r.id === id)) {
            throw new AdvisorError("CONFLICT", `Region with id "${id}" already exists.`, {
              reason: "duplicate_region_id",
              id,
              worldId: activeWorldId,
            });
          }

          let geometry: RegionGeometry;
          if (
            input.shape === "cuboid" ||
            (input.shape === undefined && (input.cornerA !== undefined || input.cornerB !== undefined))
          ) {
            geometry = buildCuboidGeometry(input.cornerA, input.cornerB, dimension, knownDimensions);
          } else if (
            input.shape === "polygon" ||
            (input.shape === undefined && input.vertices !== undefined)
          ) {
            geometry = buildPolygonGeometry(
              input.vertices,
              input.minY,
              input.maxY,
              dimension,
              knownDimensions
            );
          } else {
            throw new AdvisorError(
              "INVALID_ARGUMENT",
              'Region create requires either shape="cuboid" with cornerA/cornerB or shape="polygon" with vertices/minY/maxY.'
            );
          }

          const color = input.color !== undefined ? normalizeHexColor(input.color) : undefined;
          let notes: string | undefined;
          if (input.notes !== undefined) {
            if (typeof input.notes !== "string") {
              throw new AdvisorError("INVALID_ARGUMENT", "notes must be a string.");
            }
            notes = input.notes.trim() || undefined;
          }

          let source: RegionRecord["source"] | undefined;
          if (input.source !== undefined) {
            if (input.source.backend !== "manual" && input.source.backend !== "mapfrontiers") {
              throw new AdvisorError(
                "INVALID_ARGUMENT",
                'Region source.backend must be "manual" or "mapfrontiers".'
              );
            }
            source = {
              backend: input.source.backend,
              ...(input.source.externalId ? { externalId: input.source.externalId.trim() } : {}),
              ...(input.source.importedAt ? { importedAt: input.source.importedAt } : {}),
            };
          }

          const record: RegionRecord = {
            id,
            name,
            type,
            dimension,
            geometry,
            ...(color !== undefined ? { color } : {}),
            ...(notes !== undefined ? { notes } : {}),
            ...(source !== undefined ? { source } : {}),
            createdAt: now,
            updatedAt: now,
          };

          archive.regions.push(record);
          archive.revision += 1;
          archive.updatedAt = now;
          this.atomicWriteArchive(filePath, archive);
          return {
            revision: archive.revision,
            action: "create",
            target: "region",
            region: structuredClone(record),
            invalidatedScanCursors: true,
          };
        }

        if (input.action === "update") {
          const id = validateIdSlug(input.id);
          const idx = archive.regions.findIndex((r) => r.id === id);
          if (idx < 0) {
            throw new AdvisorError("NOT_FOUND", `Region "${id}" was not found.`);
          }
          const existingRegion = archive.regions[idx]!;
          const nextName =
            input.name !== undefined
              ? (() => {
                  if (typeof input.name !== "string" || input.name.trim().length === 0) {
                    throw new AdvisorError("INVALID_ARGUMENT", "Region name must be a non-empty string.");
                  }
                  return input.name.trim();
                })()
              : existingRegion.name;
          const nextType =
            input.type !== undefined ? normalizeRegionType(input.type) : existingRegion.type;
          const nextDimension =
            input.dimension !== undefined
              ? normalizeDimension(input.dimension)
              : existingRegion.dimension;

          let nextGeometry: RegionGeometry = existingRegion.geometry;
          const hasCuboidInputs = input.cornerA !== undefined || input.cornerB !== undefined;
          const hasPolygonInputs = input.vertices !== undefined;
          const hasYInputs = input.minY !== undefined || input.maxY !== undefined;

          if (input.shape === "cuboid" || (input.shape === undefined && hasCuboidInputs)) {
            nextGeometry = buildCuboidGeometry(
              input.cornerA,
              input.cornerB,
              nextDimension,
              knownDimensions
            );
          } else if (input.shape === "polygon" || (input.shape === undefined && hasPolygonInputs)) {
            const verts = input.vertices ?? (existingRegion.geometry.kind === "polygon" ? existingRegion.geometry.vertices : undefined);
            const minY = input.minY ?? existingRegion.geometry.minY;
            const maxY = input.maxY ?? existingRegion.geometry.maxY;
            nextGeometry = buildPolygonGeometry(verts, minY, maxY, nextDimension, knownDimensions);
          } else if (hasYInputs || input.dimension !== undefined) {
            const minY = input.minY ?? existingRegion.geometry.minY;
            const maxY = input.maxY ?? existingRegion.geometry.maxY;
            if (existingRegion.geometry.kind === "cuboid") {
              nextGeometry = buildCuboidGeometry(
                { x: existingRegion.geometry.minX, y: minY, z: existingRegion.geometry.minZ },
                { x: existingRegion.geometry.maxX, y: maxY, z: existingRegion.geometry.maxZ },
                nextDimension,
                knownDimensions
              );
            } else {
              nextGeometry = buildPolygonGeometry(
                existingRegion.geometry.vertices,
                minY,
                maxY,
                nextDimension,
                knownDimensions
              );
            }
          }

          const nextColor =
            input.color !== undefined ? normalizeHexColor(input.color) : existingRegion.color;
          const nextNotes =
            input.notes !== undefined
              ? (() => {
                  if (typeof input.notes !== "string") {
                    throw new AdvisorError("INVALID_ARGUMENT", "notes must be a string.");
                  }
                  return input.notes.trim() || undefined;
                })()
              : existingRegion.notes;

          const updated: RegionRecord = {
            ...structuredClone(existingRegion),
            name: nextName,
            type: nextType,
            dimension: nextDimension,
            geometry: nextGeometry,
            ...(nextColor !== undefined ? { color: nextColor } : {}),
            ...(nextNotes !== undefined ? { notes: nextNotes } : {}),
            updatedAt: now,
          };
          if (nextNotes === undefined) delete updated.notes;

          archive.regions[idx] = updated;
          archive.revision += 1;
          archive.updatedAt = now;
          this.atomicWriteArchive(filePath, archive);
          return {
            revision: archive.revision,
            action: "update",
            target: "region",
            region: structuredClone(updated),
            invalidatedScanCursors: true,
          };
        }

        // delete region
        const id = validateIdSlug(input.id);
        const idx = archive.regions.findIndex((r) => r.id === id);
        if (idx < 0) {
          throw new AdvisorError("NOT_FOUND", `Region "${id}" was not found.`);
        }
        archive.regions.splice(idx, 1);
        archive.revision += 1;
        archive.updatedAt = now;
        this.atomicWriteArchive(filePath, archive);
        return {
          revision: archive.revision,
          action: "delete",
          target: "region",
          deletedId: id,
          invalidatedScanCursors: true,
        };
      }

      // target === "waypoint"
      if (input.action === "create") {
        if (typeof input.name !== "string" || input.name.trim().length === 0) {
          throw new AdvisorError("INVALID_ARGUMENT", "Waypoint name must be a non-empty string.");
        }
        const name = input.name.trim();
        const dimension = normalizeDimension(input.dimension);
        if (!isPlainObject(input.position)) {
          throw new AdvisorError("INVALID_ARGUMENT", "Waypoint position { x, y, z } is required.");
        }
        const pos: BlockPos3 = {
          x: floorCoord(input.position.x, "position.x"),
          y: floorCoord(input.position.y, "position.y"),
          z: floorCoord(input.position.z, "position.z"),
        };
        const dimBounds = resolveDimensionBounds(dimension, knownDimensions);
        validateYRange(pos.y, pos.y, dimBounds, dimension);

        const id =
          input.id !== undefined
            ? validateIdSlug(input.id)
            : `wp_${randomUUID().replaceAll("-", "").slice(0, 8)}`;
        if (archive.waypoints.some((w) => w.id === id)) {
          throw new AdvisorError("CONFLICT", `Waypoint with id "${id}" already exists.`, {
            reason: "duplicate_waypoint_id",
            id,
            worldId: activeWorldId,
          });
        }

        const color = input.color !== undefined ? normalizeHexColor(input.color) : undefined;
        let notes: string | undefined;
        if (input.notes !== undefined) {
          if (typeof input.notes !== "string") {
            throw new AdvisorError("INVALID_ARGUMENT", "notes must be a string.");
          }
          notes = input.notes.trim() || undefined;
        }

        let source: WaypointRecord["source"] | undefined;
        if (input.source !== undefined) {
          const validBackends = ["manual", "player_position", "crosshair", "inspected_block", "journeymap"];
          if (!validBackends.includes(input.source.backend)) {
            throw new AdvisorError("INVALID_ARGUMENT", `Invalid waypoint source.backend "${input.source.backend}".`);
          }
          source = {
            backend: input.source.backend as NonNullable<WaypointRecord["source"]>["backend"],
            ...(input.source.blockId ? { blockId: input.source.blockId.trim() } : {}),
          };
        }

        const record: WaypointRecord = {
          id,
          name,
          dimension,
          position: pos,
          ...(color !== undefined ? { color } : {}),
          ...(notes !== undefined ? { notes } : {}),
          ...(source !== undefined ? { source } : {}),
          createdAt: now,
          updatedAt: now,
        };
        archive.waypoints.push(record);
        archive.revision += 1;
        archive.updatedAt = now;
        this.atomicWriteArchive(filePath, archive);
        return {
          revision: archive.revision,
          action: "create",
          target: "waypoint",
          waypoint: structuredClone(record),
          invalidatedScanCursors: true,
        };
      }

      if (input.action === "update") {
        const id = validateIdSlug(input.id);
        const idx = archive.waypoints.findIndex((w) => w.id === id);
        if (idx < 0) {
          throw new AdvisorError("NOT_FOUND", `Waypoint "${id}" was not found.`);
        }
        const existingWp = archive.waypoints[idx]!;
        const nextName =
          input.name !== undefined
            ? (() => {
                if (typeof input.name !== "string" || input.name.trim().length === 0) {
                  throw new AdvisorError("INVALID_ARGUMENT", "Waypoint name must be a non-empty string.");
                }
                return input.name.trim();
              })()
            : existingWp.name;
        const nextDimension =
          input.dimension !== undefined ? normalizeDimension(input.dimension) : existingWp.dimension;
        let nextPosition: BlockPos3 = existingWp.position;
        if (input.position !== undefined) {
          if (!isPlainObject(input.position)) {
            throw new AdvisorError("INVALID_ARGUMENT", "position must be an object with { x, y, z }.");
          }
          nextPosition = {
            x: floorCoord(input.position.x, "position.x"),
            y: floorCoord(input.position.y, "position.y"),
            z: floorCoord(input.position.z, "position.z"),
          };
        }
        const dimBounds = resolveDimensionBounds(nextDimension, knownDimensions);
        validateYRange(nextPosition.y, nextPosition.y, dimBounds, nextDimension);

        const nextColor = input.color !== undefined ? normalizeHexColor(input.color) : existingWp.color;
        const nextNotes =
          input.notes !== undefined
            ? (() => {
                if (typeof input.notes !== "string") {
                  throw new AdvisorError("INVALID_ARGUMENT", "notes must be a string.");
                }
                return input.notes.trim() || undefined;
              })()
            : existingWp.notes;

        const updated: WaypointRecord = {
          ...structuredClone(existingWp),
          name: nextName,
          dimension: nextDimension,
          position: nextPosition,
          ...(nextColor !== undefined ? { color: nextColor } : {}),
          ...(nextNotes !== undefined ? { notes: nextNotes } : {}),
          updatedAt: now,
        };
        if (nextNotes === undefined) delete updated.notes;

        archive.waypoints[idx] = updated;
        archive.revision += 1;
        archive.updatedAt = now;
        this.atomicWriteArchive(filePath, archive);
        return {
          revision: archive.revision,
          action: "update",
          target: "waypoint",
          waypoint: structuredClone(updated),
          invalidatedScanCursors: true,
        };
      }

      // delete waypoint
      const id = validateIdSlug(input.id);
      const idx = archive.waypoints.findIndex((w) => w.id === id);
      if (idx < 0) {
        throw new AdvisorError("NOT_FOUND", `Waypoint "${id}" was not found.`);
      }
      archive.waypoints.splice(idx, 1);
      archive.revision += 1;
      archive.updatedAt = now;
      this.atomicWriteArchive(filePath, archive);
      return {
        revision: archive.revision,
        action: "delete",
        target: "waypoint",
        deletedId: id,
        invalidatedScanCursors: true,
      };
    });
  }
}
