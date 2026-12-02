#!/usr/bin/env node

import fs from "node:fs";
import { readdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { compose } from "node:stream";
import { createZstdDecompress } from "node:zlib";
import { calculateCost } from "./pricing.js";
import { loadRolloutCache } from "./rollout-cache.js";

const HOME = os.homedir();
const codexHome = process.env.CODEX_HOME || path.join(HOME, ".codex");
const DEFAULT_MONTHS = 3;
const ROLLOUT_CHUNK_SIZE = 256 * 1024;
const ROLLOUT_CONCURRENCY = 16;
const DAY_MS = 24 * 60 * 60 * 1000;
const ROLLOUT_HEADER_BYTES = 256;
const ROLLOUT_HEADER = /^\{"timestamp":"[^"\\]*",(?:"ordinal":\d+,)?"type":"([a-z_]+)","payload":(?:\{"type":"([a-z_]+)")?/;
const DEFAULT_SESSION_DIRS = ["sessions", "archived_sessions"].map((dir) => path.join(codexHome, dir));
const USER_CACHE_ROOTS = {
  darwin: path.join(HOME, "Library", "Caches"),
  linux: process.env.XDG_CACHE_HOME || path.join(HOME, ".cache"),
  win32: process.env.LOCALAPPDATA || path.join(HOME, "AppData", "Local"),
};
const userCacheRoot = USER_CACHE_ROOTS[os.platform()];
const JETBRAINS_CACHE_DIR = userCacheRoot && path.join(userCacheRoot, "JetBrains");
const ROLLOUT_CACHE_DIR = process.env.CODEX_USAGE_CACHE_DIR
  || path.join(userCacheRoot ?? path.join(HOME, ".cache"), "codex-usage-counter");

const moneyFormatter = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const sessionDirs = options.sessionDirs.length
    ? await resolveSessionDirs(options.sessionDirs, true)
    : await discoverDefaultSessionDirs();

  const files = await listRollouts(sessionDirs);
  const cache = await loadRolloutCache(options.noCache ? null : ROLLOUT_CACHE_DIR, sessionDirs);
  const report = options.fullScan
    ? summarizeRollouts(await readRollouts(files.map((file) => ({ file })), cache), files)
    : await readRelevantRollouts(files, cache, options.months);
  await cache.save();
  const months = latestMonths(report, options.months);
  if (report.months.has("unknown")) months.push("unknown");

  printReport(report, months);
}

function parseArgs(args) {
  if (args.includes("-h") || args.includes("--help")) printUsageAndExit(0);

  const options = {
    months: DEFAULT_MONTHS,
    sessionDirs: [],
    fullScan: false,
    noCache: false,
  };

  for (let index = 0; index < args.length; index++) {
    const arg = args[index];

    if (arg === "--") continue;

    if (arg === "--full-scan") {
      options.fullScan = true;
      continue;
    }

    if (arg === "--no-cache") {
      options.noCache = true;
      continue;
    }

    if (arg === "--months" || arg === "-m") {
      options.months = parsePositiveInteger(args[++index], "--months");
      continue;
    }

    if (arg.startsWith("--months=")) {
      options.months = parsePositiveInteger(arg.slice("--months=".length), "--months");
      continue;
    }

    if (arg.startsWith("-")) printUsageAndExit(1);
    options.sessionDirs.push(expandHome(arg));
  }

  return options;
}

function printUsageAndExit(exitCode) {
  console.log(`Usage: node codex-usage.js [--months N] [--full-scan] [--no-cache] [sessions-dir ...]

Reads local Codex .jsonl and .jsonl.zst rollouts and estimates monthly API token costs.
Defaults to the latest ${DEFAULT_MONTHS} months.
Use --full-scan for histories with unreliable file timestamps.
Use --no-cache to skip reading and writing the usage cache.
Default session dirs:
  ${DEFAULT_SESSION_DIRS.join("\n  ")}${JETBRAINS_CACHE_DIR
    ? `\n  ${path.join(JETBRAINS_CACHE_DIR, "*", "aia", "codex", "sessions")}`
    : ""}
`);
  process.exit(exitCode);
}

function parsePositiveInteger(value, label) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new Error(`${label} must be a positive integer`);
  }
  return parsed;
}

function expandHome(value) {
  if (value === "~") return HOME;
  if (value.startsWith("~/")) return path.join(HOME, value.slice(2));
  return value;
}

async function discoverDefaultSessionDirs() {
  const candidates = [...DEFAULT_SESSION_DIRS];

  if (JETBRAINS_CACHE_DIR) {
    const products = await readdir(JETBRAINS_CACHE_DIR, { withFileTypes: true }).catch((error) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    candidates.push(
      ...products
        .filter((entry) => entry.isDirectory())
        .map((entry) => path.join(JETBRAINS_CACHE_DIR, entry.name, "aia", "codex", "sessions")),
    );
  }

  return resolveSessionDirs(candidates, false);
}

async function resolveSessionDirs(candidates, required) {
  const dirs = new Set();

  for (const candidate of candidates) {
    try {
      const dir = await fs.promises.realpath(candidate);
      const stats = await fs.promises.stat(dir);
      if (!stats.isDirectory()) throw new Error(`Session path is not a directory: ${candidate}`);
      dirs.add(dir);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      if (required) throw new Error(`Session directory not found: ${candidate}`);
    }
  }

  return [...dirs];
}

async function listRollouts(roots) {
  const files = new Map();
  const visited = new Set();
  const stack = [...roots];

  while (stack.length) {
    const dir = stack.pop();
    if (visited.has(dir)) continue;
    visited.add(dir);
    const entries = await readdir(dir, { withFileTypes: true });

    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) stack.push(fullPath);
      if (!entry.isFile()) continue;

      if (entry.name.endsWith(".jsonl")) {
        files.set(fullPath, fullPath);
      } else if (entry.name.endsWith(".jsonl.zst")) {
        const uncompressedPath = fullPath.slice(0, -4);
        if (!files.has(uncompressedPath)) files.set(uncompressedPath, fullPath);
      }
    }
  }

  return [...files.values()].sort();
}

async function readRelevantRollouts(files, cache, monthCount) {
  const candidates = await Promise.all(files.map(cache.inspect));
  const byMonth = new Map();
  let pending = [];
  for (const candidate of candidates) {
    const bound = latestPossibleMonth(candidate);
    if (bound === null) {
      pending.push(candidate);
    } else if (bound !== "") {
      const group = byMonth.get(bound) ?? [];
      group.push(candidate);
      byMonth.set(bound, group);
    }
  }

  const bounds = [...byMonth.keys()].sort().reverse();
  const rollouts = new Map();
  let next = 0;
  let report = summarizeRollouts(rollouts, files);
  while (pending.length || next < bounds.length) {
    const months = latestMonths(report, monthCount);
    const missing = monthCount - months.length;
    const cutoff = missing ? null : months[0];
    const start = next;
    while (next < bounds.length && (cutoff ? bounds[next] >= cutoff : next - start < missing)) {
      for (const candidate of byMonth.get(bounds[next++])) pending.push(candidate);
    }
    if (!pending.length) break;

    await readRollouts(pending, cache, rollouts);
    report = summarizeRollouts(rollouts, files);
    pending = [];
  }
  return report;
}

function latestPossibleMonth({ file, metadata, cached }) {
  if (cached) {
    let latest = "";
    for (const { month } of cached) {
      if (month === "unknown") return null;
      if (month > latest) latest = month;
    }
    return latest;
  }

  const date = path.basename(file).match(/^rollout-(\d{4}-\d{2})-\d{2}T\d{2}-\d{2}-\d{2}-.+\.jsonl(?:\.zst)?$/);
  if (!date || !metadata) return null;

  // Use last write time, since a rollout can be resumed long after its filename date.
  // Allow a day around month boundaries for timezone offsets and clock drift.
  const modified = new Date(metadata.modifiedAt + DAY_MS);
  if (!Number.isFinite(modified.getTime())) return null;
  const modifiedMonth = modified.toISOString().slice(0, 7);
  return modifiedMonth > date[1] ? modifiedMonth : date[1];
}

function latestMonths(report, count) {
  return [...report.months].filter((month) => month !== "unknown").sort().slice(-count);
}

async function readRollouts(candidates, cache, rollouts = new Map()) {
  let next = 0;
  const readNext = async () => {
    while (next < candidates.length) {
      const candidate = candidates[next++];
      const { file } = candidate;
      const inspected = "metadata" in candidate ? candidate : undefined;
      rollouts.set(file, await cache.read(file, readRolloutUsage, inspected));
    }
  };

  await Promise.all(Array.from({ length: Math.min(candidates.length, ROLLOUT_CONCURRENCY) }, readNext));
  return rollouts;
}

function summarizeRollouts(rollouts, files) {
  const report = { byModelMonth: new Map(), months: new Set() };
  const seenResponses = new Set();
  // Keep the original file order when aggregating and deduplicating responses.
  for (const file of files) {
    const entries = rollouts.get(file);
    if (!entries) continue;
    for (const entry of entries) {
      if (entry.responseId) {
        if (seenResponses.has(entry.responseId)) continue;
        seenResponses.add(entry.responseId);
      }

      addUsage(report, entry);
    }
  }

  return report;
}

async function readRolloutUsage(file) {
  try {
    return await Array.fromAsync(readSessionUsage(file));
  } catch (error) {
    throw new Error(`Could not read rollout ${file}: ${error.message}`, { cause: error });
  }
}

async function* readSessionUsage(file) {
  let model = "unknown";
  let serviceTier;
  let previousTotal = null;
  let hasResponseRecords = false;
  let threadId;
  let inheritedUntil;
  const fallbackMonth = inferMonthFromPath(file);
  const input = await openRollout(file);

  for await (const line of readUsageLines(input, () => hasResponseRecords)) {
    const record = parseJsonLine(line);
    if (!record) continue;

    const payload = record.payload ?? {};
    if (record.type === "session_meta" && threadId === undefined) {
      threadId = payload.id ?? null;
      inheritedUntil = payload.subagent_history_start_ordinal;
      continue;
    }

    if (record.ordinal < inheritedUntil) {
      // The child's running totals can start with the parent's last snapshot.
      if (record.type === "event_msg" && payload.type === "token_count") {
        previousTotal = normalizeUsage(payload.info?.total_token_usage) ?? previousTotal;
      }
      continue;
    }

    if (record.type === "turn_context") {
      model = normalizeModelName(payload.model) ?? model;
      if (payload.service_tier !== undefined) serviceTier = payload.service_tier;
      continue;
    }

    if (record.type === "event_msg" && payload.type === "thread_settings_applied") {
      const settings = payload.thread_settings;
      model = normalizeModelName(settings?.model) ?? model;
      serviceTier = settings?.service_tier;
      continue;
    }

    let usage;
    let responseId;
    if (record.type === "token_usage_record") {
      if (threadId && payload.thread_id && threadId !== payload.thread_id) continue;
      usage = normalizeUsage(payload.usage);
      if (!usage) continue;
      hasResponseRecords = true;
      responseId = payload.response_id;
    } else if (!hasResponseRecords && record.type === "event_msg" && payload.type === "token_count") {
      // New rollouts also emit cumulative snapshots, which mirror the per-response records.
      const total = normalizeUsage(payload.info?.total_token_usage);
      if (!total) continue;
      usage = previousTotal ? usageDelta(previousTotal, total) : total;
      previousTotal = total;
    } else {
      continue;
    }

    if (isZeroUsage(usage)) continue;

    const timestamp = typeof record.timestamp === "string" ? record.timestamp : undefined;
    yield {
      model,
      serviceTier,
      timestamp,
      responseId,
      month: monthFromTimestamp(timestamp) ?? fallbackMonth ?? "unknown",
      usage,
    };
  }
}

async function openRollout(file) {
  let actualPath = file;
  const handle = await fs.promises.open(file).catch((error) => {
    if (error.code !== "ENOENT") throw error;
    // Codex can compress or reopen the rollout after directory discovery.
    actualPath = file.endsWith(".zst") ? file.slice(0, -4) : `${file}.zst`;
    return fs.promises.open(actualPath);
  });
  const source = handle.createReadStream({ highWaterMark: ROLLOUT_CHUNK_SIZE });
  return actualPath.endsWith(".zst")
    ? compose(source, createZstdDecompress({ chunkSize: ROLLOUT_CHUNK_SIZE }))
    : source;
}

async function* readUsageLines(input, hasResponseRecords) {
  let fragments = [];
  let discard = false;

  for await (const chunk of input) {
    let start = 0;
    let lf = chunk.indexOf(0x0a);
    let cr = chunk.indexOf(0x0d);
    while (lf !== -1 || cr !== -1) {
      const end = cr === -1 || (lf !== -1 && lf < cr) ? lf : cr;
      if (fragments.length) {
        fragments.push(chunk.subarray(start, end));
        yield Buffer.concat(fragments).toString("utf8");
        fragments = [];
      } else if (!discard) {
        const prefix = chunk.toString("utf8", start, Math.min(end, start + ROLLOUT_HEADER_BYTES));
        if (isUsageLine(prefix, hasResponseRecords)) {
          yield end - start <= ROLLOUT_HEADER_BYTES ? prefix : chunk.toString("utf8", start, end);
        }
      }

      start = end + 1;
      discard = false;
      if (end === lf) lf = chunk.indexOf(0x0a, start);
      if (end === cr) cr = chunk.indexOf(0x0d, start);
    }

    if (start < chunk.length && !discard) {
      // Discard the rest of a transcript line as it streams in.
      const prefix = chunk.toString("utf8", start, start + ROLLOUT_HEADER_BYTES);
      discard = !fragments.length && !isUsageLine(prefix, hasResponseRecords);
      if (!discard) fragments.push(chunk.subarray(start));
    }
  }

  if (fragments.length) yield Buffer.concat(fragments).toString("utf8");
}

function isUsageLine(prefix, hasResponseRecords) {
  // An unfamiliar or incomplete header still goes through JSON.parse.
  const header = ROLLOUT_HEADER.exec(prefix);
  if (header) {
    const [, type, eventType] = header;
    switch (type) {
      case "session_meta":
      case "turn_context":
      case "token_usage_record":
        return true;
      case "event_msg":
        // Per-response records take precedence over mirrored cumulative snapshots.
        return !eventType || eventType === "thread_settings_applied"
          || (eventType === "token_count" && !hasResponseRecords());
      default:
        return false;
    }
  }

  return true;
}

function parseJsonLine(line) {
  if (!line.trim()) return null;

  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

function normalizeModelName(model) {
  return typeof model === "string" && model ? model.replace(/\[(?:none|minimal|low|medium|high|xhigh|max|ultra)\]$/, "") : null;
}

function normalizeUsage(usage) {
  if (!usage || typeof usage !== "object") return null;
  return {
    inputTokens: numberOrZero(usage.input_tokens),
    cachedInputTokens: numberOrZero(usage.cached_input_tokens),
    cacheWriteInputTokens: numberOrZero(usage.cache_write_input_tokens),
    outputTokens: numberOrZero(usage.output_tokens),
  };
}

function usageDelta(previous, current) {
  if (current.inputTokens < previous.inputTokens || current.outputTokens < previous.outputTokens) return current;

  return {
    inputTokens: current.inputTokens - previous.inputTokens,
    cachedInputTokens: Math.max(0, current.cachedInputTokens - previous.cachedInputTokens),
    cacheWriteInputTokens: Math.max(0, current.cacheWriteInputTokens - previous.cacheWriteInputTokens),
    outputTokens: current.outputTokens - previous.outputTokens,
  };
}

function numberOrZero(value) {
  return Number.isFinite(value) && value >= 0 ? value : 0;
}

function isZeroUsage(usage) {
  return usage.inputTokens === 0 && usage.outputTokens === 0;
}

function monthFromTimestamp(timestamp) {
  return typeof timestamp === "string" ? timestamp.match(/^(\d{4})-(\d{2})/)?.slice(1, 3).join("-") : null;
}

function inferMonthFromPath(file) {
  const date = path.basename(file).match(/^rollout-(\d{4}-\d{2})-/);
  if (date) return date[1];

  const parts = file.split(path.sep);
  const yearIndex = parts.findIndex((part, index) => /^\d{4}$/.test(part) && /^\d{2}$/.test(parts[index + 1] ?? ""));
  return yearIndex === -1 ? null : `${parts[yearIndex]}-${parts[yearIndex + 1]}`;
}

function addUsage(report, entry) {
  const { model, month } = entry;
  report.months.add(month);
  const key = bucketKey(model, month);
  const bucket = report.byModelMonth.get(key) ?? { model, month, cost: 0, unpriced: false };
  const cost = calculateCost(entry);

  bucket.cost += cost ?? 0;
  bucket.unpriced ||= cost === null;
  report.byModelMonth.set(key, bucket);
}

function bucketKey(model, month) {
  return `${model}\0${month}`;
}

function printReport(report, months) {
  if (!months.length) {
    console.log("No token usage found.");
    return;
  }

  const unpricedModels = new Set([...report.byModelMonth.values()]
    .filter((bucket) => bucket.unpriced && bucket.model.startsWith("gpt-") && months.includes(bucket.month))
    .map((bucket) => bucket.model));
  if (unpricedModels.size) {
    console.log(`Usage excluded from cost estimates for models without a rate: ${[...unpricedModels].sort().join(", ")}`);
    console.log("");
  }

  console.log("Estimated API token costs (USD)");
  const models = uniqueModels(report.byModelMonth);
  const rows = months.map((month) => makeMonthCostRow(report.byModelMonth, models, month));
  rows.push(makeTotalCostRow(report.byModelMonth, models, months));
  printTable(rows);
}

function uniqueModels(byModelMonth) {
  return [...new Set([...byModelMonth.values()].map(({ model }) => model))].sort();
}

function makeMonthCostRow(byModelMonth, models, month) {
  const costs = models
    .map((model) => [model, byModelMonth.get(bucketKey(model, month))?.cost ?? 0])
    .filter(([, cost]) => cost > 0);

  return [month, formatModelCosts(costs), formatMoney(sumCosts(costs))];
}

function makeTotalCostRow(byModelMonth, models, months) {
  const monthSet = new Set(months);
  const costs = models
    .map((model) => [
      model,
      [...byModelMonth.values()]
        .filter((bucket) => bucket.model === model && monthSet.has(bucket.month))
        .reduce((sum, bucket) => sum + bucket.cost, 0),
    ])
    .filter(([, cost]) => cost > 0);

  return ["TOTAL", formatModelCosts(costs), formatMoney(sumCosts(costs))];
}

function formatModelCosts(costs) {
  return costs.length ? costs.map(([model, cost]) => `${model}  ${formatMoney(cost)}`).join("\n") : "-";
}

function sumCosts(costs) {
  return costs.reduce((sum, [, cost]) => sum + cost, 0);
}

function printTable(rows) {
  const widths = columnWidths(rows);
  const divider = widths.map((width) => "-".repeat(width + 2)).join("+");

  rows.forEach((row, index) => {
    if (index > 0) console.log(divider);
    expandMultilineRow(row).forEach((line) => console.log(formatTableRow(line, widths)));
  });
}

function columnWidths(rows) {
  return [0, 1, 2].map((index) =>
    Math.max(...rows.flatMap((row) => splitCell(row[index]).map((line) => line.length))),
  );
}

function expandMultilineRow(row) {
  const columns = row.map(splitCell);
  const height = Math.max(...columns.map((column) => column.length));

  return Array.from({ length: height }, (_, rowIndex) => columns.map((column) => column[rowIndex] ?? ""));
}

function splitCell(cell) {
  return String(cell ?? "").split("\n");
}

function formatTableRow(row, widths) {
  return row
    .map((cell, index) => {
      const value = String(cell ?? "");
      const padded = index === 0 ? value.padEnd(widths[index]) : value.padStart(widths[index]);
      return ` ${padded} `;
    })
    .join("|");
}

function formatMoney(value) {
  return moneyFormatter.format(value);
}
