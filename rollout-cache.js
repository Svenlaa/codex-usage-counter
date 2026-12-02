import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";

// Bump when a rollout parser change affects the emitted usage entries.
const CACHE_VERSION = 1;

export async function loadRolloutCache(directory, sessionDirs) {
  const scope = createHash("sha256").update(JSON.stringify([...sessionDirs].sort())).digest("hex");
  const cacheFile = path.join(directory, `rollouts-v${CACHE_VERSION}-${scope}.json`);
  const previous = await readCacheFile(cacheFile);
  const next = new Map();
  let changed = false;

  return {
    async read(file, readUsage) {
      const before = await fileFingerprint(file);
      const cached = previous.get(file);
      if (before && cached?.fingerprint === before && Array.isArray(cached.entries)) {
        next.set(file, cached);
        return cached.entries;
      }

      const entries = await readUsage(file);
      // A rollout can grow or be replaced while it is being scanned.
      if (before && before === await fileFingerprint(file)) {
        next.set(file, { fingerprint: before, entries });
        changed = true;
      }
      return entries;
    },

    async save() {
      if (!changed && next.size === previous.size) return;

      const temporary = `${cacheFile}.${randomUUID()}.tmp`;
      try {
        await mkdir(directory, { recursive: true, mode: 0o700 });
        await writeFile(temporary, JSON.stringify([...next]), { mode: 0o600, flag: "wx" });
        await rename(temporary, cacheFile);
      } catch {
        // The report also works if the cache cannot be written.
        await rm(temporary, { force: true }).catch(() => {});
      }
    },
  };
}

async function readCacheFile(file) {
  try {
    return new Map(JSON.parse(await readFile(file, "utf8")));
  } catch {
    return new Map();
  }
}

async function fileFingerprint(file) {
  try {
    const stats = await stat(file, { bigint: true });
    return `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeNs}:${stats.ctimeNs}`;
  } catch {
    return null;
  }
}
