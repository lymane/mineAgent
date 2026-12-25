import { randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type {
  StorageNetworkAliasRecord,
  StorageNetworkEntry,
  StorageNetworkKind,
  StorageNetworkPos,
  WorldIdentity,
  WorldNetworkAliasArchive,
} from "./contracts.js";
import { AdvisorError } from "./errors.js";
import { resolveDefaultWorkspaceDir } from "./regions.js";
import { computeWorkspaceId } from "./workspace.js";

export interface NetworkAliasStoreOptions {
  baseDir?: string;
}

function samePos(a: StorageNetworkPos, b: StorageNetworkPos): boolean {
  return a.dimension === b.dimension && a.x === b.x && a.y === b.y && a.z === b.z;
}

export class NetworkAliasStore {
  private readonly baseDir: string;

  constructor(options?: NetworkAliasStoreOptions) {
    this.baseDir = options?.baseDir ?? resolveDefaultWorkspaceDir();
  }

  private archivePath(worldId: string): string {
    return join(this.baseDir, worldId, "networks.json");
  }

  private loadArchive(world: WorldIdentity): WorldNetworkAliasArchive {
    const worldId = computeWorkspaceId(world);
    const filePath = this.archivePath(worldId);
    if (!existsSync(filePath)) {
      return {
        schemaVersion: 1,
        worldId,
        revision: 0,
        updatedAt: new Date(0).toISOString(),
        aliases: [],
      };
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(filePath, "utf8"));
    } catch (err) {
      throw new AdvisorError(
        "CORRUPT_DATA",
        `Corrupted networks.json at ${filePath}: ${err instanceof Error ? err.message : String(err)}`
      );
    }

    if (
      typeof parsed !== "object" ||
      parsed === null ||
      (parsed as { schemaVersion?: unknown }).schemaVersion !== 1 ||
      !Array.isArray((parsed as { aliases?: unknown }).aliases)
    ) {
      throw new AdvisorError("CORRUPT_DATA", `Invalid networks.json schema at ${filePath}.`);
    }

    return parsed as WorldNetworkAliasArchive;
  }

  private saveArchive(archive: WorldNetworkAliasArchive): void {
    const filePath = this.archivePath(archive.worldId);
    mkdirSync(dirname(filePath), { recursive: true });
    const tmpPath = `${filePath}.tmp.${randomUUID()}`;
    const payload = JSON.stringify(archive, null, 2) + "\n";
    let fd: number | undefined;
    try {
      fd = openSync(tmpPath, "w", 0o600);
      writeSync(fd, payload, 0, "utf8");
      fsyncSync(fd);
      closeSync(fd);
      fd = undefined;
      renameSync(tmpPath, filePath);
    } catch (err) {
      if (fd !== undefined) {
        try {
          closeSync(fd);
        } catch {
          // ignore
        }
      }
      if (existsSync(tmpPath)) {
        try {
          unlinkSync(tmpPath);
        } catch {
          // ignore
        }
      }
      throw err;
    }
  }

  list(world: WorldIdentity): { worldId: string; revision: number; aliases: StorageNetworkAliasRecord[] } {
    const archive = this.loadArchive(world);
    return {
      worldId: archive.worldId,
      revision: archive.revision,
      aliases: structuredClone(archive.aliases),
    };
  }

  bindAlias(
    world: WorldIdentity,
    input: {
      networkId: string;
      networkKind: StorageNetworkKind;
      name: string;
      pivot: StorageNetworkPos;
      expectedRevision: number;
    }
  ): { worldId: string; revision: number; aliases: StorageNetworkAliasRecord[] } {
    const name = input.name.trim();
    if (!name) {
      throw new AdvisorError("INVALID_ARGUMENT", "Network alias name must be a non-empty string.");
    }
    const archive = this.loadArchive(world);
    if (input.expectedRevision !== archive.revision) {
      throw new AdvisorError(
        "CONFLICT",
        `Network alias revision mismatch: expected ${input.expectedRevision}, actual ${archive.revision}.`,
        { expectedRevision: input.expectedRevision, actualRevision: archive.revision }
      );
    }

    const now = new Date().toISOString();
    const existingIdx = archive.aliases.findIndex((a) => a.networkId === input.networkId);
    const nextRecord: StorageNetworkAliasRecord = {
      networkId: input.networkId,
      networkKind: input.networkKind,
      name,
      pivot: structuredClone(input.pivot),
      createdAt: existingIdx >= 0 ? archive.aliases[existingIdx]!.createdAt : now,
      updatedAt: now,
    };

    const nextAliases = [...archive.aliases];
    if (existingIdx >= 0) {
      nextAliases[existingIdx] = nextRecord;
    } else {
      nextAliases.push(nextRecord);
    }

    const nextArchive: WorldNetworkAliasArchive = {
      schemaVersion: 1,
      worldId: archive.worldId,
      revision: archive.revision + 1,
      updatedAt: now,
      aliases: nextAliases,
    };
    this.saveArchive(nextArchive);
    return {
      worldId: nextArchive.worldId,
      revision: nextArchive.revision,
      aliases: structuredClone(nextArchive.aliases),
    };
  }

  deleteAlias(
    world: WorldIdentity,
    input: { networkId: string; expectedRevision: number }
  ): { worldId: string; revision: number; aliases: StorageNetworkAliasRecord[] } {
    const archive = this.loadArchive(world);
    if (input.expectedRevision !== archive.revision) {
      throw new AdvisorError(
        "CONFLICT",
        `Network alias revision mismatch: expected ${input.expectedRevision}, actual ${archive.revision}.`,
        { expectedRevision: input.expectedRevision, actualRevision: archive.revision }
      );
    }
    const idx = archive.aliases.findIndex((a) => a.networkId === input.networkId);
    if (idx < 0) {
      throw new AdvisorError("NOT_FOUND", `Network alias for "${input.networkId}" not found.`);
    }
    const nextAliases = archive.aliases.filter((a) => a.networkId !== input.networkId);
    const nextArchive: WorldNetworkAliasArchive = {
      schemaVersion: 1,
      worldId: archive.worldId,
      revision: archive.revision + 1,
      updatedAt: new Date().toISOString(),
      aliases: nextAliases,
    };
    this.saveArchive(nextArchive);
    return {
      worldId: nextArchive.worldId,
      revision: nextArchive.revision,
      aliases: structuredClone(nextArchive.aliases),
    };
  }

  enrichNetworks(
    world: WorldIdentity,
    networks: StorageNetworkEntry[]
  ): { worldId: string; revision: number; aliases: StorageNetworkAliasRecord[]; networks: StorageNetworkEntry[] } {
    const loaded = this.list(world);
    const byId = new Map(loaded.aliases.map((a) => [a.networkId, a]));

    const enriched = networks.map((net) => {
      const exact = byId.get(net.networkId);
      if (exact) {
        const pivotChanged = net.pivot ? !samePos(exact.pivot, net.pivot) : false;
        return {
          ...net,
          name: exact.name,
          aliasMatchedBy: "networkId" as const,
          pivotChanged,
        };
      }
      if (net.pivot) {
        const byPivot = loaded.aliases.find((a) => samePos(a.pivot, net.pivot!));
        if (byPivot) {
          return {
            ...net,
            name: byPivot.name,
            aliasMatchedBy: "pivot" as const,
            pivotChanged: byPivot.networkId !== net.networkId,
          };
        }
      }
      return net;
    });

    return {
      worldId: loaded.worldId,
      revision: loaded.revision,
      aliases: loaded.aliases,
      networks: enriched,
    };
  }
}
