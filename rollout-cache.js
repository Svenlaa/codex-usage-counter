import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";

// Bump when a rollout parser change affects the emitted usage entries.
const CACHE_VERSION = 1;

export async function loadRolloutCache(directory, sessionDirs) {
  const scope = directory && createHash("sha256").update(JSON.stringify([...sessionDirs].sort())).digest("hex");
  const cacheFile = directory && path.join(directory, `rollouts-v${CACHE_VERSION}-${scope}.json`);
  const previous = cacheFile ? await readCacheFile(cacheFile) : new Map();
  const next = new Map();
  let changed = false;

  async function inspect(file) {
    const metadata = await fileMetadata(file);
    const saved = previous.get(file);
    const cached = metadata && saved?.fingerprint === metadata.fingerprint && Array.isArray(saved.entries)
      ? saved.entries
      : null;
    if (cached) next.set(file, saved);
    return { file, metadata, cached };
  }

  return {
    inspect,
    async read(file, readUsage, inspected) {
      if (!cacheFile) return readUsage(file);

      const { metadata, cached } = inspected ?? await inspect(file);
      if (cached) return cached;

      const entries = await readUsage(file);
      // A rollout can grow or be replaced while it is being scanned.
      if (metadata && metadata.fingerprint === (await fileMetadata(file))?.fingerprint) {
        next.set(file, { fingerprint: metadata.fingerprint, entries });
        changed = true;
      }
      return entries;
    },

    async save() {
      if (!cacheFile || (!changed && next.size === previous.size)) return;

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

async function fileMetadata(file) {
  try {
    const stats = await stat(file, { bigint: true });
    return {
      fingerprint: `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeNs}:${stats.ctimeNs}`,
      modifiedAt: Number(stats.mtimeMs),
    };
  } catch {
    return null;
  }
}
