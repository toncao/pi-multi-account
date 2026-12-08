/**
 * One numbering scheme, one spelling.
 *
 * Tolerant matchers keep a pre-rename install WORKING, but they cannot stop it DISPLAYING
 * `anthropic-account-2` beside a freshly created `anthropic-3` in `/login`, `/model`, `switch`,
 * and every failover notice. Only rewriting the stored ids can, and that rewrite touches the
 * file holding the user's credentials — so what is tested here is mostly what it REFUSES to do:
 * rename somebody else's provider, overwrite a canonical key with a legacy one, or write
 * anything at all on an install that is already migrated.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  canonicalSlotId,
  legacySlotRenames,
  migrateLegacySlotIds,
  migrationPlanFor,
  renameSlotIdsDeep,
} from "../legacy-slot-migration.ts";

/** Stands in for `classifyProvider`: the families this extension actually owns. */
const MANAGED = /^(?:anthropic|openai-codex|kimi-coding|cursor|ollama|alibaba)(?:-account)?-\d+$/;
const isManagedSlot = (id: string) => MANAGED.test(id);

const paths = (root: string) => ({
  auth: join(root, "auth.json"),
  sidecar: join(root, "pi-multi-account-proxy-oauth.json"),
  models: join(root, "models.json"),
  state: join(root, "provider-failover-state.json"),
  config: join(root, "provider-failover.json"),
});

test("legacy account infix is removed without changing the slot number", () => {
  // The number IS the account. Renaming `-account-2` to anything but `-2` would silently point
  // the session at a different subscription.
  assert.equal(canonicalSlotId("anthropic-account-2"), "anthropic-2");
  assert.equal(canonicalSlotId("openai-codex-account-4"), "openai-codex-4");
  assert.equal(canonicalSlotId("kimi-coding-account-11"), "kimi-coding-11");
  // Already canonical, or not a numbered slot at all: nothing to do.
  assert.equal(canonicalSlotId("anthropic-2"), undefined);
  assert.equal(canonicalSlotId("anthropic"), undefined);
  assert.equal(canonicalSlotId("openai-codex"), undefined);
});

test("only managed provider slot ids become migration candidates", () => {
  const renames = legacySlotRenames(
    [
      "anthropic-account-2",
      "openai-codex-account-4",
      "my-account-2", // the user's own provider — not ours to rename
      "zai",
      "anthropic-3",
    ],
    isManagedSlot,
  );
  assert.deepEqual(renames, [
    { from: "anthropic-account-2", to: "anthropic-2" },
    { from: "openai-codex-account-4", to: "openai-codex-4" },
  ]);
});

test("deep migration handles keys, bare slot ids, and provider/model references", () => {
  const document = {
    exhaustedUntilByProvider: { "openai-codex-account-2": 123 },
    exhaustedUntilByModel: { "openai-codex-account-2/gpt-5.5": 456 },
    fallbacks: ["anthropic", "openai-codex-account-2", "my-account-2"],
    lastUserModel: { provider: "openai-codex-account-2", id: "gpt-5.5" },
    pendingFrom: "openai-codex-account-2/gpt-5.6-sol",
    providers: {
      "openai-codex-account-2": {
        // A slot id inside a longer string is NOT a slot id: rewriting a substring of a URL is
        // how a cosmetic migration turns into a broken route. Routes are republished anyway.
        baseUrl: "http://127.0.0.1:41977/openai-codex-account-2",
      },
    },
  };
  const plan = migrationPlanFor(document, isManagedSlot);
  assert.deepEqual([...plan], [["openai-codex-account-2", "openai-codex-2"]]);

  const migrated = renameSlotIdsDeep(document, plan) as typeof document;
  assert.deepEqual(migrated.exhaustedUntilByProvider, { "openai-codex-2": 123 });
  assert.deepEqual(migrated.exhaustedUntilByModel, { "openai-codex-2/gpt-5.5": 456 });
  assert.deepEqual(migrated.fallbacks, ["anthropic", "openai-codex-2", "my-account-2"]);
  assert.deepEqual(migrated.lastUserModel, { provider: "openai-codex-2", id: "gpt-5.5" });
  assert.equal(migrated.pendingFrom, "openai-codex-2/gpt-5.6-sol");
  assert.ok(migrated.providers["openai-codex-2" as keyof typeof migrated.providers]);
  assert.equal(
    migrated.providers["openai-codex-2" as keyof typeof migrated.providers].baseUrl,
    "http://127.0.0.1:41977/openai-codex-account-2",
  );
});

test("provider/model keys collide just like bare provider keys", () => {
  const state = {
    exhaustedUntilByModel: {
      "openai-codex-account-2/gpt-5.5": 100,
      "openai-codex-2/gpt-5.5": 200,
    },
  };
  assert.deepEqual([...migrationPlanFor(state, isManagedSlot)], []);
  assert.deepEqual(renameSlotIdsDeep(state, migrationPlanFor(state, isManagedSlot)), state);
});

test("a legacy key never overwrites an already-present canonical key", () => {
  // An install that logged in after the rename holds both spellings. They are two different
  // accounts' credentials; collapsing them would spend the wrong subscription.
  const root = mkdtempSync(join(tmpdir(), "legacy-slot-collision-"));
  const files = paths(root);
  try {
    const auth = {
      "anthropic-account-2": { type: "oauth", access: "legacy-token", refresh: "legacy-refresh" },
      "anthropic-2": { type: "oauth", access: "current-token", refresh: "current-refresh" },
      "openai-codex-account-3": { type: "oauth", access: "codex-token", refresh: "codex-refresh" },
    };
    writeFileSync(files.auth, JSON.stringify(auth));

    assert.deepEqual([...migrationPlanFor(auth, isManagedSlot)], [
      ["openai-codex-account-3", "openai-codex-3"],
    ]);

    const result = migrateLegacySlotIds(files, isManagedSlot);
    const migrated = JSON.parse(readFileSync(files.auth, "utf8"));
    assert.deepEqual(result.renamed, [{ from: "openai-codex-account-3", to: "openai-codex-3" }]);
    assert.equal(migrated["anthropic-2"].access, "current-token");
    assert.equal(migrated["anthropic-account-2"].access, "legacy-token");
    assert.equal(migrated["openai-codex-3"].access, "codex-token");
    assert.equal(migrated["openai-codex-account-3"], undefined);
    assert.deepEqual(result.failed, []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("credential migration keeps auth and sidecar names coupled when either half collides", () => {
  const root = mkdtempSync(join(tmpdir(), "legacy-slot-cross-file-collision-"));
  const files = paths(root);
  try {
    const auth = {
      "anthropic-account-2": { type: "api_key", key: "legacy-placeholder" },
      "anthropic-2": { type: "oauth", access: "canonical-token", refresh: "canonical-refresh" },
    };
    const sidecar = {
      "anthropic-account-2": { type: "oauth", access: "legacy-token", refresh: "legacy-refresh" },
    };
    writeFileSync(files.auth, JSON.stringify(auth));
    writeFileSync(files.sidecar, JSON.stringify(sidecar));

    const result = migrateLegacySlotIds(files, isManagedSlot);
    assert.deepEqual(result, { renamed: [], files: [], failed: [] });
    assert.deepEqual(JSON.parse(readFileSync(files.auth, "utf8")), auth);
    assert.deepEqual(JSON.parse(readFileSync(files.sidecar, "utf8")), sidecar);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("installation migration rewrites every owned file and is idempotent", () => {
  const root = mkdtempSync(join(tmpdir(), "legacy-slot-migration-"));
  const files = paths(root);
  const read = (path: string) => JSON.parse(readFileSync(path, "utf8"));
  try {
    writeFileSync(
      files.auth,
      JSON.stringify({
        anthropic: { type: "oauth", access: "base", refresh: "base-r" },
        "openai-codex-account-2": { type: "api_key", key: "pi-multi-account-proxy" },
        "my-account-2": { type: "api_key", key: "not-ours" },
      }),
    );
    writeFileSync(
      files.sidecar,
      JSON.stringify({
        "openai-codex-account-2": { type: "oauth", access: "codex", refresh: "codex-r" },
      }),
    );
    writeFileSync(
      files.models,
      JSON.stringify({
        providers: {
          "kimi-coding-account-2": { api: "anthropic-messages", models: [{ id: "k3" }] },
          "my-account-2": { api: "openai-completions", models: [{ id: "mine" }] },
        },
      }),
    );
    writeFileSync(
      files.state,
      JSON.stringify({
        stateVersion: 5,
        exhaustedUntilByProvider: { "openai-codex-account-2": 1 },
        exhaustedUntilByModel: { "openai-codex-account-2/gpt-5.5": 2 },
        lastUserModel: { provider: "kimi-coding-account-2", id: "k3" },
      }),
    );
    writeFileSync(
      files.config,
      JSON.stringify({
        enabled: true,
        fallbacks: ["anthropic", "openai-codex-account-2", "kimi-coding-account-2"],
      }),
    );

    const result = migrateLegacySlotIds(files, isManagedSlot);
    assert.deepEqual(result.failed, []);
    assert.deepEqual(result.files.sort(), ["auth", "config", "models", "sidecar", "state"]);
    assert.deepEqual(result.renamed.map((r) => `${r.from}→${r.to}`).sort(), [
      "kimi-coding-account-2→kimi-coding-2",
      "openai-codex-account-2→openai-codex-2",
    ]);

    const auth = read(files.auth);
    assert.equal(auth["openai-codex-2"].key, "pi-multi-account-proxy");
    assert.equal(auth["openai-codex-account-2"], undefined);
    assert.equal(auth.anthropic.access, "base", "the base provider is not a numbered slot");
    assert.equal(auth["my-account-2"].key, "not-ours", "someone else's provider is left alone");
    assert.equal(read(files.sidecar)["openai-codex-2"].access, "codex");
    assert.ok(read(files.models).providers["kimi-coding-2"]);
    assert.ok(read(files.models).providers["my-account-2"]);
    const state = read(files.state);
    assert.deepEqual(state.exhaustedUntilByProvider, { "openai-codex-2": 1 });
    assert.deepEqual(state.exhaustedUntilByModel, { "openai-codex-2/gpt-5.5": 2 });
    assert.deepEqual(state.lastUserModel, { provider: "kimi-coding-2", id: "k3" });
    assert.deepEqual(read(files.config).fallbacks, [
      "anthropic",
      "openai-codex-2",
      "kimi-coding-2",
    ]);

    // Re-running finds nothing and writes nothing: no rename, no file touched, no lock taken.
    const before = Object.values(files).map((path) => readFileSync(path, "utf8"));
    const again = migrateLegacySlotIds(files, isManagedSlot);
    assert.deepEqual(again, { renamed: [], files: [], failed: [] });
    assert.deepEqual(
      Object.values(files).map((path) => readFileSync(path, "utf8")),
      before,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
