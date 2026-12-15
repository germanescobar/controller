import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import type { ModelUsage } from "../../shared/session-usage.js";
import { estimateUsd, type RequestTokens } from "./token-pricing.js";

interface Measurement {
  model: string | null;
  time: number;
  countersAt: number;
  counts: RequestTokens;
}

/** Stream local logs and retain only counters, never prompts or responses. */
export async function readProviderUsage(
  files: string[], provider: string, thread: string, savedModel: string | null, start: number, end: number
): Promise<{ tokens: ModelUsage[]; lastActivity: number } | null> {
  const requests = new Map<string, Measurement>();
  for (const file of files) {
    let model = savedModel;
    const lines = createInterface({ input: createReadStream(file), crlfDelay: Infinity });
    for await (const line of lines) {
      if (!line.includes('"usage"') && !line.includes('"token_count"') && !line.includes('"turn_context"')) continue;
      const event = parseEvent(line);
      if (!event) continue;
      if (provider === "codex" && event.type === "turn_context") {
        model = event.payload?.model || savedModel;
        continue;
      }
      const time = Date.parse(event.timestamp);
      if (!Number.isFinite(time) || time >= end) continue;
      const request = measurement(provider, event, thread, model);
      if (!request || !valid(request.counts)) continue;
      const prior = requests.get(request.key);
      if (prior && provider === "claude") {
        // Attribute the message to its first block, but keep the latest counters
        // across copies. Blocks in the same millisecond have cumulative output.
        prior.time = Math.min(prior.time, time);
        if (time < prior.countersAt) continue;
        if (time === prior.countersAt && request.counts.output <= prior.counts.output) continue;
      } else if (prior && prior.time <= time) {
        // Codex status updates can repeat the last request.
        continue;
      }
      requests.set(request.key, {
        time: Math.min(prior?.time ?? time, time),
        countersAt: time, counts: request.counts, model: request.model,
      });
    }
  }
  return aggregate(requests.values(), start);
}

function aggregate(requests: Iterable<Measurement>, start: number) {
  const totals = new Map<string | null, ModelUsage>();
  let lastActivity = -Infinity;
  for (const { model, time, counts } of requests) {
    if (time < start) continue;
    lastActivity = Math.max(lastActivity, time);
    const row = totals.get(model) ?? { model, input: 0, cached: 0, writes: 0, output: 0, costUsd: 0 };
    const price = estimateUsd(model, counts);
    row.costUsd = price === null || row.costUsd === null ? null : row.costUsd + price;
    row.input += counts.input;
    row.cached += counts.cached;
    row.writes += counts.writes;
    row.output += counts.output;
    totals.set(model, row);
  }
  return totals.size ? { tokens: [...totals.values()], lastActivity } : null;
}

function measurement(provider: string, event: LogEvent, thread: string, model: string | null) {
  if (provider === "codex") {
    const payload = event.payload;
    const usage = payload?.info?.last_token_usage;
    const total = payload?.info?.total_token_usage?.total_tokens;
    if (event.type !== "event_msg" || payload?.type !== "token_count" || !usage || !Number.isSafeInteger(total) || !total) return;
    if (usage.input_tokens === 0 && usage.output_tokens === 0) return;
    return {
      key: String(total), model,
      counts: inclusive(usage.input_tokens, usage.output_tokens, usage.cached_input_tokens, usage.cache_write_input_tokens),
    };
  }
  if (event.sessionId !== thread) return;
  if (provider === "claude") {
    const message = event.message;
    const usage = message?.usage;
    if (event.type !== "assistant" || !message?.id || !usage || message.model === "<synthetic>") return;
    return {
      key: message.id, model: message.model || model,
      counts: {
        input: usage.input_tokens, output: usage.output_tokens,
        cached: usage.cache_read_input_tokens ?? 0,
        writes: usage.cache_creation_input_tokens ?? 0,
        hourWrites: usage.cache_creation?.ephemeral_1h_input_tokens ?? 0,
      },
    };
  }
  const usage = event.data?.usage;
  if (event.type !== "assistant_response" || !event.id || !usage) return;
  return {
    key: event.id, model,
    counts: inclusive(usage.inputTokens, usage.outputTokens, usage.cachedTokens, usage.cacheWriteTokens),
  };
}

// Codex and Anita report cache hits within input. Claude separates them.
function inclusive(input: number, output: number, cached = 0, writes = 0): RequestTokens {
  return { input: input - cached - writes, cached, writes, output, hourWrites: 0 };
}

function valid(counts: RequestTokens) {
  return counts.hourWrites <= counts.writes &&
    Object.values(counts).every(n => Number.isSafeInteger(n) && n >= 0);
}

interface LogEvent {
  type: string;
  timestamp: string;
  id?: string;
  sessionId?: string;
  payload?: {
    model?: string;
    type?: string;
    info?: {
      total_token_usage?: { total_tokens: number };
      last_token_usage?: {
        input_tokens: number; output_tokens: number;
        cached_input_tokens?: number; cache_write_input_tokens?: number;
      };
    };
  };
  message?: {
    id: string;
    model?: string;
    usage?: {
      input_tokens: number; output_tokens: number;
      cache_read_input_tokens?: number; cache_creation_input_tokens?: number;
      cache_creation?: { ephemeral_1h_input_tokens?: number };
    };
  };
  data?: { usage?: { inputTokens: number; outputTokens: number; cachedTokens?: number; cacheWriteTokens?: number } };
}

function parseEvent(line: string): LogEvent | null {
  try {
    const event: LogEvent = JSON.parse(line);
    if (typeof event?.timestamp !== "string" || typeof event.type !== "string") return null;
    if (event.payload?.model && typeof event.payload.model !== "string") return null;
    if (event.message?.model && typeof event.message.model !== "string") return null;
    return event;
  } catch {
    return null; // Ignore malformed or partially appended lines.
  }
}
