import { useEffect, useMemo, useState } from "react";
import { fetchModels, type Model } from "../api.ts";

const EMPTY_MODELS: Model[] = [];

// Each visit (including A → B → A) and retry gets its own catalog request.
export function useComposerModels(
  viewKey: string,
  provider: string,
  enabled: boolean,
  preferredModel: string,
  fetchCatalog: (provider: string) => Promise<Model[]> = fetchModels,
) {
  const [attempt, setAttempt] = useState(0);
  const scope = useMemo(() => ({ provider, enabled }), [viewKey, provider, enabled, attempt]);
  const [result, setResult] = useState<{ scope: typeof scope; models: Model[] | null }>();

  useEffect(() => {
    if (!scope.enabled) return;
    let cancelled = false;
    void fetchCatalog(scope.provider).then(
      (models) => {
        if (!cancelled) setResult({ scope, models });
      },
      () => {
        if (!cancelled) setResult({ scope, models: null });
      },
    );
    return () => { cancelled = true; };
  }, [scope, fetchCatalog]);

  const current = result?.scope === scope ? result : undefined;
  const models = current?.models ?? EMPTY_MODELS;
  // Honor existing Claude pins without offering retired IDs as new choices.
  const savedClaudePin = provider === "claude" &&
    (preferredModel === "claude-opus-5" || preferredModel === "claude-sonnet-5");
  const preferredAvailable = models.some((model) => model.id === preferredModel) ||
    (savedClaudePin && !!current?.models);
  return {
    models,
    selectedModel: preferredAvailable ? preferredModel : models[0]?.id ?? "",
    ready: !!current,
    failed: current?.models === null,
    scope,
    retry: () => setAttempt((previous) => previous + 1),
  };
}
