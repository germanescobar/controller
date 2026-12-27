import type { TokenCounts } from "../../shared/session-usage.js";

export interface RequestTokens extends TokenCounts {
  hourWrites: number;
}

/*
 * Standard USD per million tokens, checked 2026-12-14. Cache writes use
 * the default retention unless the provider identifies one-hour writes.
 * https://developers.openai.com/api/docs/pricing
 * https://platform.claude.com/docs/en/about-claude/pricing
 * https://registry.ollama.com/pricing
 * https://openrouter.ai/models (individual model pages)
 */
type Rates = [input: number, cached: number, output: number, write?: number, hourWrite?: number];
const prices = new Map<string, Rates>([
  ["gpt-6.3-astra", [8, 0.4, 40, 10]],
  ["gpt-6.2-astra", [8, 0.4, 40, 10]],
  ["gpt-6-astra", [10, 1, 50, 12.5]],
  ["gpt-6.2-sol", [2, 0.1, 10, 2.5]],
  ["gpt-6.1-sol", [2, 0.1, 10, 2.5]],
  ["gpt-6-sol", [2, 0.2, 10, 2.5]],
  ["gpt-5.6-sol", [5, 0.5, 30, 6.25]],
  ["gpt-5.5", [5, 0.5, 30]],
  // Claude 5.6 standard rates checked 2026-12-27.
  ["claude-opus-5-6", [4, 0.2, 20, 5, 8]],
  ["claude-sonnet-5-6", [2, 0.1, 10, 2.5, 4]],
  ["claude-opus-5-5", [4, 0.2, 20, 5, 8]],
  ["claude-opus-5", [5, 0.5, 25, 6.25, 10]],
  ["claude-opus-4-8", [5, 0.5, 25, 6.25, 10]],
  ["claude-sonnet-4-6", [3, 0.3, 15, 3.75, 6]],
  ["claude-fable-5-2", [8, 0.2, 40, 10, 16]],
  ["claude-fable-5", [10, 1, 50, 12.5, 20]],
  ["ollama-cloud/minimax-m3.1-flash", [0.15, 0.015, 0.60]],
  ["ollama-cloud/minimax-m3", [0.60, 0.12, 2.40]],
  ["ollama-cloud/deepseek-v4.1-flash:1017", [0.30, 0.006, 1.20]],
  ["openrouter/deepseek/deepseek-v4.1-flash-1017", [0.026, 0.0013, 0.26]],
  ["openrouter/minimax/minimax-m4", [0.80, 0.05, 3.10]],
  ["openrouter/minimax/minimax-m3", [0.23, 0.05, 0.96]],
]);

/** Apply long-context rates per request before aggregating sessions. */
export function estimateUsd(model: string | null, counts: RequestTokens): number | null {
  if (!model) return null;
  const rates = prices.get(model);
  if (!rates) return null;
  const [input, cached, output, write, hourWrite] = rates;
  const shortWrites = counts.writes - counts.hourWrites;
  if ((shortWrites && !write) || (counts.hourWrites && !hourWrite)) return null;
  const long = model.startsWith("gpt-") && counts.input + counts.cached + counts.writes > 272_000;
  const prompt = counts.input * input + counts.cached * cached +
    shortWrites * (write ?? 0) + counts.hourWrites * (hourWrite ?? 0);
  return (prompt * (long ? 2 : 1) + counts.output * output * (long ? 1.5 : 1)) / 1_000_000;
}
