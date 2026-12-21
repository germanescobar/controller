import fs from "node:fs/promises";
import { lock } from "proper-lockfile";
import { readJsonRegistry, RegistryParseError, withLock, writeJsonRegistry } from "./json-registry.js";
import { apiKeysFile, ensureOrchestratorHome } from "./paths.js";

/**
 * A single editable value on a provider (e.g., the API token, an account id).
 * Single-key providers expose one field; multi-field providers expose several.
 */
export interface ProviderField {
  /** Stable id used in the API and the JSON store (e.g., "apiToken"). */
  id: string;
  /** Human label rendered in the Settings UI (e.g., "API token"). */
  label: string;
  /** Environment variable injected into the spawned agent process. */
  envVar: string;
  /** True when the value is a secret (masked in the UI, password input). */
  secret: boolean;
}

export interface ProviderConfig {
  id: string;
  name: string;
  /** When present, the provider exposes a single value (back-compat shape). */
  envVar?: string;
  /** All editable fields on the provider. Always populated at module load. */
  fields: ProviderField[];
}

const FIELD_API_TOKEN: ProviderField = {
  id: "apiToken",
  label: "API key",
  envVar: "",
  secret: true,
};

function singleFieldProvider(
  id: string,
  name: string,
  envVar: string
): ProviderConfig {
  return {
    id,
    name,
    envVar,
    fields: [{ ...FIELD_API_TOKEN, envVar }],
  };
}

export const PROVIDERS: ProviderConfig[] = [
  singleFieldProvider("ollama-cloud", "Ollama Cloud", "OLLAMA_API_KEY"),
  singleFieldProvider("openrouter", "OpenRouter", "OPENROUTER_API_KEY"),
  {
    id: "cloudflare",
    name: "Cloudflare",
    fields: [
      {
        id: "accountId",
        label: "Account ID",
        envVar: "CLOUDFLARE_ACCOUNT_ID",
        secret: false,
      },
      {
        id: "apiToken",
        label: "API token",
        envVar: "CLOUDFLARE_API_TOKEN",
        secret: true,
      },
      {
        id: "aiGatewayId",
        label: "AI Gateway ID",
        envVar: "CLOUDFLARE_AI_GATEWAY_ID",
        secret: false,
      },
    ],
  },
];

// Provider ids no longer supported. A stored key for any of these is pruned
// the next time the store is read so it stops being surfaced or injected.
const REMOVED_PROVIDER_IDS = ["openai", "groq"];

/**
 * Persisted shape: provider id -> field id -> value. The first nesting is
 * always the provider id (so multi-field providers group their fields) and
 * the second is the field id, which is stable across releases.
 */
type ApiKeyStore = Record<string, Record<string, string>>;

type StoredProviders = Record<string, string | Record<string, string>>;

// Validate the whole snapshot before pruning anything. A partially valid
// document must never replace the last good backup.
function validateStore(raw: unknown): StoredProviders {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Invalid provider settings");
  }
  for (const [id, entry] of Object.entries(raw)) {
    if (typeof entry === "string") {
      if (REMOVED_PROVIDER_IDS.includes(id) || getProvider(id)?.fields.length === 1) continue;
      throw new Error("Invalid single-field provider");
    }
    if (
      !entry ||
      typeof entry !== "object" ||
      Array.isArray(entry) ||
      Object.values(entry).some((value) => typeof value !== "string")
    ) {
      throw new Error("Invalid provider fields");
    }
  }
  return raw as StoredProviders;
}

function normalizeStore(raw: StoredProviders): ApiKeyStore {
  const store: ApiKeyStore = Object.create(null);
  for (const [id, entry] of Object.entries(raw)) {
    if (REMOVED_PROVIDER_IDS.includes(id)) continue;
    const provider = getProvider(id);
    if (typeof entry === "string") {
      if (entry && provider) store[id] = { [provider.fields[0].id]: entry };
      continue;
    }
    const fields = Object.entries(entry).filter(
      ([field, value]) => value && (!provider || getField(provider, field))
    );
    if (fields.length) store[id] = Object.fromEntries(fields);
  }
  return store;
}

async function secureExistingFile(file: string): Promise<void> {
  const stat = await fs.lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!stat) return;
  if (!stat.isFile()) throw new Error(`Expected a regular provider settings file at ${file}`);
  if ((stat.mode & 0o777) !== 0o600) await fs.chmod(file, 0o600);
}

export class InvalidProviderSettingsError extends Error {
  constructor() {
    super("Invalid provider settings. No valid backup available.");
  }
}

async function loadSnapshot(file: string, backup: string) {
  try {
    const options = { defaultValue: null, validate: validateStore };
    const primary = await readJsonRegistry<StoredProviders | null>(file, { ...options, backup });
    if (primary.value !== null) return primary;
    // Only a genuinely new installation may start with an empty store.
    const { value } = await readJsonRegistry<StoredProviders | null>(backup, options);
    return { value, fromBackup: value !== null };
  } catch (error) {
    // JSON.parse diagnostics can quote secret bytes. Do not attach the cause.
    if (error instanceof RegistryParseError) {
      throw new InvalidProviderSettingsError();
    }
    throw error;
  }
}

// Even reads may repair or migrate the file. Serialize the entire operation
// locally and across Controller processes sharing the same home.
async function accessStore(edit?: (store: ApiKeyStore) => void): Promise<ApiKeyStore> {
  const file = apiKeysFile();
  const backup = file + ".bak";
  return withLock(file, async () => {
    await ensureOrchestratorHome();
    const release = await lock(file, {
      realpath: false,
      // Allow a crashed writer’s default 10-second lock lease to expire.
      retries: { retries: 120, minTimeout: 20, maxTimeout: 100 },
    });
    try {
      await secureExistingFile(file);
      await secureExistingFile(backup);
      const { value, fromBackup } = await loadSnapshot(file, backup);
      const store = normalizeStore(value ?? {});
      edit?.(store);
      if (fromBackup || JSON.stringify(value ?? {}) !== JSON.stringify(store)) {
        // Commit the validated previous snapshot atomically too. During
        // recovery the backup is the only good copy and must stay untouched.
        if (value && !fromBackup) {
          await writeJsonRegistry(backup, value, { backup: false });
        }
        await writeJsonRegistry(file, store, { backup: false });
        if (fromBackup) console.warn(`Recovered provider settings from ${backup}`);
      }
      return store;
    } finally {
      await release();
    }
  });
}

function getProvider(providerId: string): ProviderConfig | undefined {
  return PROVIDERS.find((p) => p.id === providerId);
}

function getField(
  provider: ProviderConfig,
  fieldId: string
): ProviderField | undefined {
  return provider.fields.find((f) => f.id === fieldId);
}

/** Returns the configured value for a single field, or null when unset. */
export async function getApiKeyField(
  providerId: string,
  fieldId: string
): Promise<string | null> {
  const provider = getProvider(providerId);
  if (!provider) return null;
  if (!getField(provider, fieldId)) return null;
  const store = await accessStore();
  return store[providerId]?.[fieldId] ?? null;
}

/** Sets a single field on a provider. Empty values clear the field. */
export async function setApiKeyField(
  providerId: string,
  fieldId: string,
  value: string
): Promise<void> {
  const provider = getProvider(providerId);
  if (!provider) throw new Error(`Unknown provider: ${providerId}`);
  if (!getField(provider, fieldId)) {
    throw new Error(`Unknown field: ${providerId}.${fieldId}`);
  }
  const trimmed = value.trim();
  await accessStore((store) => {
    if (trimmed) {
      store[providerId] ??= {};
      store[providerId][fieldId] = trimmed;
    } else if (store[providerId]) {
      delete store[providerId][fieldId];
      if (!Object.keys(store[providerId]).length) delete store[providerId];
    }
  });
}

/** Removes a single field on a provider. The provider entry stays if other fields exist. */
export async function deleteApiKeyField(
  providerId: string,
  fieldId: string
): Promise<void> {
  const provider = getProvider(providerId);
  if (!provider) return;
  if (!getField(provider, fieldId)) return;
  await setApiKeyField(providerId, fieldId, "");
}

/**
 * Back-compat helpers for single-field providers. The route layer and the
 * legacy tests call these; multi-field providers should use the field-level
 * helpers above.
 */
export async function getApiKey(providerId: string): Promise<string | null> {
  const provider = getProvider(providerId);
  if (!provider) return null;
  if (provider.fields.length !== 1) {
    // Treat multi-field providers as "configured" but the legacy single-key
    // surface returns null to avoid leaking the wrong field.
    return null;
  }
  return getApiKeyField(providerId, provider.fields[0].id);
}

export async function setApiKey(
  providerId: string,
  key: string
): Promise<void> {
  const provider = getProvider(providerId);
  if (!provider) throw new Error(`Unknown provider: ${providerId}`);
  if (provider.fields.length !== 1) {
    throw new Error(
      `Provider ${providerId} is multi-field; set fields individually.`
    );
  }
  await setApiKeyField(providerId, provider.fields[0].id, key);
}

export async function deleteApiKey(providerId: string): Promise<void> {
  const provider = getProvider(providerId);
  if (!provider) return;
  if (provider.fields.length !== 1) return;
  await deleteApiKeyField(providerId, provider.fields[0].id);
}

/** Returns provider IDs that have at least one field configured. */
export async function getConfiguredProviders(): Promise<string[]> {
  const store = await accessStore();
  return Object.keys(store).filter(
    (id) => store[id] && Object.keys(store[id]).length > 0
  );
}

/** Build env vars object for all configured provider fields. */
export async function getApiKeyEnvVars(): Promise<Record<string, string>> {
  const store = await accessStore();
  const env: Record<string, string> = {};
  for (const provider of PROVIDERS) {
    const entry = store[provider.id];
    if (!entry) continue;
    for (const field of provider.fields) {
      const value = entry[field.id];
      if (value) env[field.envVar] = value;
    }
  }
  return env;
}
