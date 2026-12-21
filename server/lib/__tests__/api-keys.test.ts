import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { _setJsonRegistryFs } from "../json-registry.js";
import os from "node:os";
import path from "node:path";
import {
  PROVIDERS,
  getConfiguredProviders,
  getApiKeyEnvVars,
  getApiKeyField,
  setApiKeyField,
  deleteApiKeyField,
} from "../api-keys.js";
import { apiKeysFile } from "../paths.js";

function withTempHome(seed: Record<string, unknown>, run: () => Promise<void>): Promise<void> {
  const dir = mkdtempSync(path.join(os.tmpdir(), "api-keys-"));
  const original = process.env.CONTROLLER_HOME;
  process.env.CONTROLLER_HOME = dir;
  writeFileSync(path.join(dir, "api-keys.json"), JSON.stringify(seed, null, 2));
  return run().finally(() => {
    if (original === undefined) delete process.env.CONTROLLER_HOME;
    else process.env.CONTROLLER_HOME = original;
    rmSync(dir, { recursive: true, force: true });
  });
}

test("PROVIDERS no longer includes OpenAI", () => {
  assert.ok(!PROVIDERS.some((p) => p.id === "openai"));
});

test("a stored OpenAI key is pruned on read", async () => {
  await withTempHome({ openai: "sk-old", openrouter: "ork-keep" }, async () => {
    const configured = await getConfiguredProviders();
    assert.ok(!configured.includes("openai"));
    assert.ok(configured.includes("openrouter"));

    const env = await getApiKeyEnvVars();
    assert.equal(env.OPENAI_API_KEY, undefined);
    assert.equal(env.OPENROUTER_API_KEY, "ork-keep");

    // Prune persists to disk. The legacy single-value shape is normalized to
    // the multi-field shape on first read, and the removed OpenAI entry is
    // dropped in the same pass.
    const onDisk = JSON.parse(readFileSync(apiKeysFile(), "utf-8"));
    assert.equal("openai" in onDisk, false);
    assert.deepEqual(onDisk.openrouter, { apiToken: "ork-keep" });
    assert.ok(existsSync(apiKeysFile()));
  });
});

test("Cloudflare provider exposes account id, token, and gateway id fields", () => {
  const cloudflare = PROVIDERS.find((p) => p.id === "cloudflare");
  assert.ok(cloudflare, "Cloudflare provider should be registered");
  assert.equal(cloudflare.fields.length, 3);
  const fieldIds = cloudflare.fields.map((f) => f.id);
  assert.deepEqual(fieldIds, ["accountId", "apiToken", "aiGatewayId"]);
  const envVars = cloudflare.fields.map((f) => f.envVar);
  assert.deepEqual(envVars, [
    "CLOUDFLARE_ACCOUNT_ID",
    "CLOUDFLARE_API_TOKEN",
    "CLOUDFLARE_AI_GATEWAY_ID",
  ]);
  // Only the API token is a secret; account and gateway ids are non-sensitive
  // identifiers.
  const secretMap = Object.fromEntries(cloudflare.fields.map((f) => [f.id, f.secret]));
  assert.equal(secretMap.apiToken, true);
  assert.equal(secretMap.accountId, false);
  assert.equal(secretMap.aiGatewayId, false);
});

test("legacy single-field providers still expose a single env-var binding", () => {
  for (const provider of PROVIDERS) {
    if (provider.id === "cloudflare") continue;
    assert.equal(provider.fields.length, 1, `${provider.id} should have one field`);
    assert.ok(provider.envVar, `${provider.id} should keep its envVar shorthand`);
    assert.equal(provider.fields[0].envVar, provider.envVar);
  }
});

test("Cloudflare fields are stored independently and injected as separate env vars", async () => {
  await withTempHome({}, async () => {
    await setApiKeyField("cloudflare", "accountId", "acc-1");
    await setApiKeyField("cloudflare", "apiToken", "tok-1");
    await setApiKeyField("cloudflare", "aiGatewayId", "gw-1");

    const onDisk = JSON.parse(readFileSync(apiKeysFile(), "utf-8"));
    assert.deepEqual(onDisk.cloudflare, {
      accountId: "acc-1",
      apiToken: "tok-1",
      aiGatewayId: "gw-1",
    });

    const env = await getApiKeyEnvVars();
    assert.equal(env.CLOUDFLARE_ACCOUNT_ID, "acc-1");
    assert.equal(env.CLOUDFLARE_API_TOKEN, "tok-1");
    assert.equal(env.CLOUDFLARE_AI_GATEWAY_ID, "gw-1");

    // Deleting one field leaves the others intact.
    await deleteApiKeyField("cloudflare", "aiGatewayId");
    assert.equal(await getApiKeyField("cloudflare", "aiGatewayId"), null);
    assert.equal(await getApiKeyField("cloudflare", "accountId"), "acc-1");
    assert.equal(await getApiKeyField("cloudflare", "apiToken"), "tok-1");

    const after = JSON.parse(readFileSync(apiKeysFile(), "utf-8"));
    assert.deepEqual(after.cloudflare, { accountId: "acc-1", apiToken: "tok-1" });
  });
});

test("deleting the last Cloudflare field removes the provider entry", async () => {
  await withTempHome({}, async () => {
    await setApiKeyField("cloudflare", "apiToken", "tok-1");
    let onDisk = JSON.parse(readFileSync(apiKeysFile(), "utf-8"));
    assert.ok("cloudflare" in onDisk);
    await deleteApiKeyField("cloudflare", "apiToken");
    onDisk = JSON.parse(readFileSync(apiKeysFile(), "utf-8"));
    assert.equal("cloudflare" in onDisk, false);
    assert.deepEqual(await getConfiguredProviders(), []);
  });
});

test("setting an empty Cloudflare field clears just that field", async () => {
  await withTempHome({}, async () => {
    await setApiKeyField("cloudflare", "apiToken", "tok-1");
    await setApiKeyField("cloudflare", "accountId", "acc-1");
    await setApiKeyField("cloudflare", "accountId", "   ");
    const onDisk = JSON.parse(readFileSync(apiKeysFile(), "utf-8"));
    assert.deepEqual(onDisk.cloudflare, { apiToken: "tok-1" });
  });
});

test("unknown field ids are rejected by setApiKeyField", async () => {
  await withTempHome({}, async () => {
    await assert.rejects(
      setApiKeyField("cloudflare", "totallyMadeUp", "x")
    );
    await assert.rejects(setApiKeyField("nope", "apiToken", "x"));
  });
});

test("fields whose id no longer exists on the provider are pruned on read", async () => {
  // Simulate a stored value referencing a field id that has since been
  // renamed or removed from the Cloudflare provider schema. The same
  // "all or nothing" pass that drops removed providers must also drop
  // orphaned fields and rewrite the file so the surface stays consistent.
  await withTempHome(
    { cloudflare: { apiToken: "tok-1", legacyField: "stale" } },
    async () => {
      const accountId = await getApiKeyField("cloudflare", "accountId");
      assert.equal(accountId, null);

      const onDisk = JSON.parse(readFileSync(apiKeysFile(), "utf-8"));
      assert.deepEqual(onDisk.cloudflare, { apiToken: "tok-1" });
    }
  );
});

test("simultaneous edits, deletes and pruning preserve unrelated fields", async () => {
  await withTempHome({ openai: "removed", cloudflare: { apiToken: "old" } }, async () => {
    await Promise.all([
      getConfiguredProviders(),
      setApiKeyField("cloudflare", "accountId", "account"),
      setApiKeyField("cloudflare", "aiGatewayId", "gateway"),
      deleteApiKeyField("cloudflare", "apiToken"),
      setApiKeyField("openrouter", "apiToken", "dummy"),
    ]);
    assert.deepEqual(JSON.parse(readFileSync(apiKeysFile(), "utf8")), {
      cloudflare: { accountId: "account", aiGatewayId: "gateway" },
      openrouter: { apiToken: "dummy" },
    });
  });
});

test("separate processes can edit the same provider", async () => {
  await withTempHome({}, async () => {
    const moduleUrl = new URL("../api-keys.ts", import.meta.url);
    const fields = ["accountId", "apiToken", "aiGatewayId"];
    await Promise.all(fields.map((field) => promisify(execFile)(process.execPath, [
      "--import", "tsx", "--input-type=module", "-e",
      `import { setApiKeyField } from "${moduleUrl}";
       await setApiKeyField("cloudflare", "${field}", "dummy-${field}");`,
    ])));
    for (const field of fields) {
      assert.equal(await getApiKeyField("cloudflare", field), "dummy-" + field);
    }
  });
});

test("new and pre-existing settings and backups are private", async () => {
  await withTempHome({}, async () => {
    const file = apiKeysFile();
    rmSync(file);
    assert.deepEqual(await getConfiguredProviders(), []);
    await setApiKeyField("openrouter", "apiToken", "first");
    await setApiKeyField("openrouter", "apiToken", "second");
    for (const target of [file, file + ".bak"]) {
      assert.equal(statSync(target).mode & 0o777, 0o600);
      chmodSync(target, 0o644);
    }
    await getConfiguredProviders();
    for (const target of [file, file + ".bak"]) {
      assert.equal(statSync(target).mode & 0o777, 0o600);
    }
  });
});

test("corrupt settings cannot be silently reset by reads, saves or deletes", async () => {
  await withTempHome({}, async () => {
    const file = apiKeysFile();
    for (const bad of ['dummy-secret{', 'null', '[]', '{"cloudflare":"dummy-secret"}',
      '{"openrouter":"dummy-secret","cloudflare":{"apiToken":42}}']) {
      writeFileSync(file, bad);
      for (const operation of [
        getConfiguredProviders,
        () => setApiKeyField("openrouter", "apiToken", "replacement"),
        () => deleteApiKeyField("openrouter", "apiToken"),
      ]) {
        await assert.rejects(operation(), (error: Error) => {
          assert.match(error.message, /Invalid provider settings/);
          assert.doesNotMatch(error.message, /dummy-secret/);
          assert.equal(error.cause, undefined);
          return true;
        });
        assert.equal(readFileSync(file, "utf8"), bad);
      }
    }
    const invalidBackup = '{"cloudflare":{"apiToken":[]}}';
    writeFileSync(file + ".bak", invalidBackup);
    await assert.rejects(getApiKeyEnvVars(), /No valid backup/);
    rmSync(file);
    await assert.rejects(getConfiguredProviders(), /No valid backup/);
    assert.equal(readFileSync(file + ".bak", "utf8"), invalidBackup);
    assert.ok(!existsSync(file));
  });
});

test("recovery validates and preserves the backup for malformed or missing primaries", async () => {
  await withTempHome({ cloudflare: [] }, async () => {
    const file = apiKeysFile();
    const backup = JSON.stringify({ openrouter: "dummy" });
    writeFileSync(file + ".bak", backup);
    await setApiKeyField("cloudflare", "accountId", "account");
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), {
      openrouter: { apiToken: "dummy" }, cloudflare: { accountId: "account" },
    });
    assert.equal(readFileSync(file + ".bak", "utf8"), backup);
    rmSync(file);
    assert.equal((await getApiKeyEnvVars()).OPENROUTER_API_KEY, "dummy");
    assert.ok(existsSync(file));
  });
});

test("failed swaps leave a usable snapshot even during recovery", async () => {
  await withTempHome({ openrouter: { apiToken: "original" } }, async () => {
    const file = apiKeysFile();
    const original = readFileSync(file, "utf8");
    const fs = _setJsonRegistryFs(null);
    try {
      for (const target of [file + ".bak", file]) {
        _setJsonRegistryFs({
          ...fs,
          async rename(from, to) {
            if (to === target) {
              assert.equal(statSync(from).mode & 0o777, 0o600);
              throw new Error("interrupted rename");
            }
            await fs.rename(from, to);
          },
        });
        await assert.rejects(setApiKeyField("openrouter", "apiToken", "new"), /interrupted rename/);
        assert.equal(readFileSync(file, "utf8"), original);
      }
      writeFileSync(file, "{");
      await assert.rejects(setApiKeyField("openrouter", "apiToken", "new"), /interrupted rename/);
      assert.equal(readFileSync(file + ".bak", "utf8"), original);
    } finally {
      _setJsonRegistryFs(fs);
    }
    assert.equal((await getApiKeyEnvVars()).OPENROUTER_API_KEY, "original");
  });
});

test("I/O failures propagate without falling back or overwriting settings", async () => {
  await withTempHome({ openrouter: "dummy" }, async () => {
    const file = apiKeysFile();
    const original = readFileSync(file, "utf8");
    writeFileSync(file + ".bak", "{}");
    const fs = _setJsonRegistryFs(null);
    try {
      _setJsonRegistryFs({
        ...fs,
        async readFile() { throw Object.assign(new Error("read failed"), { code: "EIO" }); },
      });
      await assert.rejects(setApiKeyField("openrouter", "apiToken", "new"), { code: "EIO" });
      assert.equal(readFileSync(file, "utf8"), original);
      assert.equal(readFileSync(file + ".bak", "utf8"), "{}");
    } finally {
      _setJsonRegistryFs(fs);
    }
  });
});

test("a partial temporary write cannot truncate the live settings", async () => {
  await withTempHome({ openrouter: { apiToken: "original" } }, async () => {
    const file = apiKeysFile();
    const original = readFileSync(file, "utf8");
    const fs = _setJsonRegistryFs(null);
    try {
      _setJsonRegistryFs({
        ...fs,
        async open(target, flags, mode) {
          const handle = await fs.open(target, flags, mode);
          if (!target.startsWith(file + ".tmp-")) return handle;
          return {
            async writeFile(data, encoding) {
              await handle.writeFile(data.slice(0, 7), encoding);
              throw new Error("interrupted write");
            },
            sync: () => handle.sync(),
            close: () => handle.close(),
          };
        },
      });
      await assert.rejects(setApiKeyField("openrouter", "apiToken", "new"), /interrupted write/);
    } finally {
      _setJsonRegistryFs(fs);
    }
    assert.equal(readFileSync(file, "utf8"), original);
    assert.equal((await getApiKeyEnvVars()).OPENROUTER_API_KEY, "original");
  });
});

test("production provider routes report safe JSON to the settings client and recover", async (t) => {
  const { default: express } = await import("express");
  const { apiKeysRouter } = await import("../../routes/api-keys.js");
  const { fetchProviders, setProviderField, deleteProviderField } = await import("../../../client/src/api.ts");
  await withTempHome({}, async () => {
    const file = apiKeysFile();
    const malformed = "dummy-secret{";
    writeFileSync(file, malformed);
    const app = express();
    app.set("env", "production");
    app.use(express.json());
    app.use("/api/api-keys", apiKeysRouter);
    const server = app.listen(0, "127.0.0.1");
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("listening", resolve);
        server.once("error", reject);
      });
      const address = server.address();
      assert.ok(address && typeof address === "object");
      const origin = "http://127.0.0.1:" + address.port;
      const request = globalThis.fetch;
      const responses: Response[] = [];
      // Supply the browser's origin while exercising the actual client and router.
      t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
        const response = await request(new URL(url, origin), init);
        if (!response.ok) responses.push(response.clone());
        return response;
      });
      const save = () => setProviderField("openrouter", "apiToken", "dummy-new");
      const message = "Invalid provider settings. No valid backup available.";
      for (const operation of [
        save, fetchProviders, () => deleteProviderField("openrouter", "apiToken"),
      ]) {
        await assert.rejects(operation(), { message });
        const response = responses.shift()!;
        assert.equal(response.status, 500);
        assert.match(response.headers.get("content-type") ?? "", /^application\/json/);
        assert.deepEqual(await response.json(), { error: message });
        assert.equal(readFileSync(file, "utf8"), malformed);
        assert.ok(!existsSync(file + ".bak"));
      }
      // A filesystem failure includes a local path internally. Never expose it.
      mkdirSync(file + ".bak");
      await assert.rejects(save(), { message: "Could not save provider settings." });
      assert.deepEqual(await responses.shift()!.json(), { error: "Could not save provider settings." });
      assert.equal(readFileSync(file, "utf8"), malformed);
      rmSync(file + ".bak", { recursive: true });

      writeFileSync(file + ".bak", JSON.stringify({ cloudflare: { accountId: "dummy-id" } }));
      await save();
      assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), {
        cloudflare: { accountId: "dummy-id" }, openrouter: { apiToken: "dummy-new" },
      });
    } finally {
      t.mock.restoreAll();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
