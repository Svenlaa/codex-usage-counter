// Global OpenAI API rates in USD per million tokens, checked 2026-12-02.
// https://developers.openai.com/api/docs/pricing
// https://developers.openai.com/api/docs/changelog
const PRICES = {
  "gpt-6.2-astra": { input: 8, cached: 0.4, output: 40, cacheWrite: 10, longContext: true, fast: 2, batch: true, ultrafast: 6 },
  "gpt-6.2-sol": { input: 2, cached: 0.1, output: 10, cacheWrite: 2.5, longContext: true, fast: 2, batch: true, ultrafast: 6 },
  "gpt-6.1-sol": { input: 2, cached: 0.1, output: 10, cacheWrite: 2.5, longContext: true, fast: 2, batch: true, flex: true, ultrafast: 6 },
  "gpt-6.1-terra": { input: 1, cached: 0.05, output: 5, cacheWrite: 1.25, longContext: true, fast: 2, batch: true, flex: true },
  "gpt-6-astra": { input: 10, cached: 1, output: 50, cacheWrite: 12.5, longContext: true, fast: 2, batch: true, flex: true, ultrafast: 6 },
  "gpt-6-sol": { input: 2, cached: 0.2, output: 10, cacheWrite: 2.5, longContext: true, fast: 2, batch: true, flex: true },
  "gpt-6-luna": { input: 0.1, cached: 0.01, output: 0.5, cacheWrite: 0.125, longContext: true, fast: 2, batch: true, flex: true },
  "gpt-5.6-sol": { input: 5, cached: 0.5, output: 30, cacheWrite: 6.25, longContext: true, fast: 2, batch: true, flex: true },
  "gpt-5.6-terra": { input: 2, cached: 0.2, output: 12, cacheWrite: 2.5, longContext: true, fast: 2, batch: true, flex: true },
  "gpt-5.6-luna": { input: 0.2, cached: 0.02, output: 1.2, cacheWrite: 0.25, longContext: true, fast: 2, batch: true, flex: true },
  "gpt-5.5": { input: 5, cached: 0.5, output: 30, longContext: true, fast: 2.5, batch: true, flex: true },
  "gpt-5.5-pro": { input: 30, output: 180, longContext: true, batch: true },
  "gpt-5.4": { input: 2.5, cached: 0.25, output: 15, longContext: true, fast: 2, batch: true, flex: true },
  "gpt-5.4-pro": { input: 30, output: 180, longContext: true, batch: true },
  "gpt-5.4-mini": { input: 0.75, cached: 0.075, output: 4.5, fast: 2, batch: true, flex: true },
  "gpt-5.4-nano": { input: 0.2, cached: 0.02, output: 1.25, batch: true, flex: true },
  "gpt-5.3-codex": { input: 1.75, cached: 0.175, output: 14, fast: 2 },
  "gpt-5.2-codex": { input: 1.75, cached: 0.175, output: 14 },
  "gpt-5.2": { input: 1.75, cached: 0.175, output: 14, fast: 2, batch: true, flex: true },
  "gpt-5.1-codex-max": { input: 1.25, cached: 0.125, output: 10 },
  "gpt-5.1-codex-mini": { input: 0.25, cached: 0.025, output: 2 },
  "gpt-5.1-codex": { input: 1.25, cached: 0.125, output: 10 },
  "gpt-5.1": { input: 1.25, cached: 0.125, output: 10, fast: 2, batch: true },
  "gpt-5-codex": { input: 1.25, cached: 0.125, output: 10 },
  "gpt-5": { input: 1.25, cached: 0.125, output: 10, fast: 2, batch: true, flex: true },
  "gpt-5-mini": { input: 0.25, cached: 0.025, output: 2, fast: 1.8, batch: true, flex: true },
  // https://help.openai.com/en/articles/11369540-using-codex-with-your-chatgpt-plan
  "codex-auto-review": { input: 0, cached: 0, output: 0 },
};

export function calculateCost({ model, timestamp, serviceTier, usage }) {
  const baseModel = model.replace(/-\d{4}-\d{2}-\d{2}$/, "");
  const priceModel = baseModel === "gpt-5.6" ? "gpt-5.6-sol" : baseModel;
  if (!Object.hasOwn(PRICES, priceModel)) return null;

  const day = timestamp?.slice(0, 10);
  let price = PRICES[priceModel];
  if (priceModel === "gpt-5.6-sol" && day >= "2026-08-21" && day <= "2026-11-30") {
    price = { ...price, input: 4, cached: 0.4, output: 20, cacheWrite: 5 };
  }

  const cached = Math.min(usage.cachedInputTokens, usage.inputTokens);
  const cacheWrite = Math.min(usage.cacheWriteInputTokens, usage.inputTokens - cached);
  const uncached = usage.inputTokens - cached - cacheWrite;
  const inputCost = uncached * price.input + cached * (price.cached ?? price.input)
    + cacheWrite * (price.cacheWrite ?? price.input);
  const outputCost = usage.outputTokens * price.output;
  const contextCost = price.longContext && usage.inputTokens > 272_000
    ? 2 * inputCost + 1.5 * outputCost
    : inputCost + outputCost;
  return contextCost * tierMultiplier(price, priceModel, serviceTier, timestamp) / 1_000_000;
}

function tierMultiplier(price, model, serviceTier, timestamp) {
  switch (serviceTier) {
    case "priority":
    case "fast":
      return price.fast ?? 1;
    case "ultrafast":
      // March 1 at midnight Pacific time is 08:00 UTC.
      if (model.startsWith("gpt-6.2-") && (!timestamp || Date.parse(timestamp) < Date.UTC(2027, 2, 1, 8))) return 3;
      return price.ultrafast ?? 1;
    case "batch":
      return price.batch ? 0.5 : 1;
    case "flex":
      return price.flex ? 0.5 : 1;
    default:
      return 1;
  }
}
