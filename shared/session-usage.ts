export interface UsageCounts {
  prompts: number;
  toolCalls: number;
  failures: number;
}

export interface SessionUsage extends UsageCounts {
  projectId: string;
  worktreeId: string | null;
  task: { id: string; title: string } | null;
  sessionId: string;
  title?: string;
  provider: string | null;
  model: string | null;
  lastActivity: number;
  tokens: ModelUsage[];
}

/** Disjoint token buckets. Output already includes reasoning. */
export interface TokenCounts {
  input: number;
  cached: number;
  writes: number;
  output: number;
}

export interface ModelUsage extends TokenCounts {
  model: string | null;
  costUsd: number | null;
}
