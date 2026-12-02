import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, readdir, realpath, rm, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { zstdCompressSync } from "node:zlib";
import { calculateCost } from "../pricing.js";
import { loadRolloutCache } from "../rollout-cache.js";

const cli = fileURLToPath(new URL("../codex-usage.js", import.meta.url));

function runUsage(root, ...dirs) {
  return execFileSync(process.execPath, [cli, root, ...dirs], {
    encoding: "utf8",
    env: { ...process.env, CODEX_USAGE_CACHE_DIR: path.join(root, "cache") },
  });
}

test("reads compressed and legacy rollouts without charging mirrored or inherited usage", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "codex-usage-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const archives = path.join(root, "archived_sessions");
  await mkdir(archives);

  const usage = {
    input_tokens: 100_000,
    cached_input_tokens: 50_000,
    output_tokens: 10_000,
    reasoning_output_tokens: 2_000,
  };
  const inherited = { input_tokens: 1_000_000, cached_input_tokens: 0, output_tokens: 100_000 };
  const total = { input_tokens: 1_100_000, cached_input_tokens: 50_000, output_tokens: 110_000 };
  const timestamp = "2026-12-01T10:00:00Z";
  const record = (ordinal, type, payload) => ({ timestamp, ordinal, type, payload });
  const snapshot = (ordinal, totalUsage) => record(ordinal, "event_msg", {
    type: "token_count",
    info: { total_token_usage: totalUsage, last_token_usage: usage },
  });
  const context = (ordinal, model) => record(ordinal, "turn_context", { model });
  const jsonl = (records) => records.map((entry) => JSON.stringify(entry)).join("\r\n") + "\r\n";

  const legacy = jsonl([
    context(0, "gpt-5.3-codex"),
    snapshot(1, usage),
    snapshot(2, usage),
  ]);
  const legacyPath = path.join(root, "legacy.jsonl");
  await writeFile(legacyPath, legacy);
  await writeFile(legacyPath + ".zst", zstdCompressSync(legacy));

  const response = record(5, "token_usage_record", {
    thread_id: "child",
    response_id: "response-1",
    usage,
  });
  const modern = jsonl([
    record(0, "session_meta", { id: "child", subagent_history_start_ordinal: 2 }),
    snapshot(1, inherited),
    record(2, "event_msg", {
      thread_settings: { model: "gpt-6.2-sol", service_tier: "priority" },
      type: "thread_settings_applied",
    }),
    context(3, "gpt-6.2-sol[max]"),
    record(4, "response_item", { type: "message", content: "ü".repeat(150_000) }),
    response,
    snapshot(6, total),
    response,
    record(8, "token_usage_record", { response_id: "response-2", usage }),
  ]);
  await writeFile(path.join(archives, "modern.jsonl.zst"), zstdCompressSync(modern));

  const output = runUsage(root, archives);
  assert.equal(runUsage(root, archives), output);
  assert.match(output, /gpt-5\.3-codex\s+\$0\.24/);
  assert.match(output, /gpt-6\.2-sol\s+\$0\.82/);
  assert.match(output, /TOTAL.*\$1\.06/);
});

test("starts legacy child deltas at the inherited snapshot and accepts a reset", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "codex-usage-legacy-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = (ordinal, input_tokens) => ({
    ordinal,
    type: "event_msg",
    payload: { type: "token_count", info: { total_token_usage: { input_tokens } } },
  });
  const events = [
    { ordinal: 0, type: "session_meta", payload: { subagent_history_start_ordinal: 2 } },
    snapshot(1, 200_000),
    { ordinal: 2, type: "turn_context", payload: { model: "gpt-6.2-sol" } },
    snapshot(3, 300_000),
    snapshot(4, 50_000),
  ];
  await writeFile(path.join(root, "rollout-2026-11-29T10-00-00-example.jsonl"),
    events.map((entry) => JSON.stringify(entry)).join("\r"));

  const output = runUsage(root);
  assert.match(output, /2026-11.*gpt-6\.2-sol\s+\$0\.30/);
});

test("reuses unchanged rollouts and refreshes changed or damaged cache entries", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "codex-usage-cache-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const rollout = path.join(root, "rollout.jsonl");
  const directory = path.join(root, "cache");
  let reads = 0;
  const readUsage = async (file) => {
    reads++;
    return [{ model: await readFile(file, "utf8") }];
  };
  const scan = async () => {
    const cache = await loadRolloutCache(directory, [root]);
    const entries = await cache.read(rollout, readUsage);
    await cache.save();
    return entries;
  };

  await writeFile(rollout, "gpt-6.2-sol");
  assert.deepEqual(await scan(), [{ model: "gpt-6.2-sol" }]);
  assert.deepEqual(await scan(), [{ model: "gpt-6.2-sol" }]);
  assert.equal(reads, 1);

  await writeFile(rollout, "gpt-6-astra");
  assert.deepEqual(await scan(), [{ model: "gpt-6-astra" }]);
  assert.equal(reads, 2);

  const [cacheFile] = await readdir(directory);
  await writeFile(path.join(directory, cacheFile), "{");
  assert.deepEqual(await scan(), [{ model: "gpt-6-astra" }]);
  assert.equal(reads, 3);
});

test("skips old compressed rollouts and includes older chats with recent usage", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "codex-usage-relevant-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const writeRollout = async (started, modified, timestamp) => {
    const file = path.join(root, `rollout-${started}T12-00-00-example.jsonl.zst`);
    const records = timestamp ? [
      { timestamp, type: "turn_context", payload: { model: "gpt-6.2-sol" } },
      { timestamp, type: "token_usage_record", payload: { usage: { input_tokens: 100_000 } } },
    ] : [];
    await writeFile(file, zstdCompressSync(records.map((record) => JSON.stringify(record)).join("\n")));
    const time = new Date(modified);
    await utimes(file, time, time);
    return realpath(file);
  };

  const old = await writeRollout("2026-03-12", "2026-03-12", "2026-03-12T12:00:00Z");
  const resumed = await writeRollout("2026-03-13", "2026-09-10", "2026-09-10T12:00:00Z");
  await writeRollout("2026-11-15", "2026-11-15", "2026-11-15T12:00:00Z");
  await writeRollout("2026-12-01", "2026-12-01");

  const uncached = runUsage(root, "--no-cache", "--months", "2");
  assert.ok(!(await readdir(root)).includes("cache"));
  const output = runUsage(root, "--months", "2");
  assert.equal(uncached, output);
  assert.match(output, /2026-09.*\$0\.20/);
  assert.match(output, /2026-11.*\$0\.20/);
  assert.doesNotMatch(output, /2026-03/);
  const [cacheFile] = await readdir(path.join(root, "cache"));
  const cached = new Map(JSON.parse(await readFile(path.join(root, "cache", cacheFile), "utf8")));
  assert.ok(cached.has(resumed));
  assert.ok(!cached.has(old));
  assert.equal(runUsage(root, "--full-scan", "--months", "2"), output);
  assert.match(runUsage(root, "--months", "3"), /2026-03.*\$0\.20/);

  await writeRollout("2026-03-14", "2026-03-14", "2026-12-02T12:00:00Z");
  const backdated = runUsage(root, "--full-scan", "--months", "1");
  assert.match(backdated, /2026-12.*\$0\.20/);
  assert.equal(runUsage(root, "--full-scan", "--no-cache", "--months", "1"), backdated);
  assert.match(runUsage(root, "--no-cache", "--months", "1"), /2026-11.*\$0\.20/);
  assert.match(runUsage(root, "--months", "1"), /2026-12.*\$0\.20/);
});

test("prices cached input, cache writes, long context, and recorded service tiers", () => {
  const usage = { inputTokens: 300_000, cachedInputTokens: 100_000, cacheWriteInputTokens: 100_000, outputTokens: 10_000 };
  const cost = (model, serviceTier, timestamp) => calculateCost({ model, usage, serviceTier, timestamp }).toFixed(2);
  assert.equal(cost("gpt-6.2-sol", "priority"), "2.14");
  assert.equal(cost("gpt-6.2-sol", "batch"), "0.54");
  assert.equal(cost("gpt-6.1-sol", "flex"), "0.54");
  assert.equal(cost("gpt-6.2-sol", "ultrafast", "2027-03-01T07:59:59Z"), "3.21");
  assert.equal(cost("gpt-6.2-sol", "ultrafast", "2027-03-01T08:00:00Z"), "6.42");
  assert.equal(cost("gpt-5.6-sol", "default", "2026-11-30T12:00:00Z"), "2.18");
  assert.equal(cost("gpt-5.6-sol", "default", "2026-12-01T12:00:00Z"), "2.80");
  assert.equal(cost("codex-auto-review", "priority"), "0.00");
  assert.equal(calculateCost({ model: "local-model", usage }), null);
});
