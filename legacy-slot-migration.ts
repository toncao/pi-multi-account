/**
 * One numbering scheme, one spelling.
 *
 * Rotation slots are `anthropic-2`, `openai-codex-2`, … — the `-account-` infix is gone. The
 * slot id is not an internal detail: it is the name `/login` offers, `/model` lists, `switch`
 * accepts, and every failover notice and quota footer prints. `anthropic-account-2` next to
 * `anthropic-3` is one numbering scheme in two spellings, and there is no way to tell from the
 * list which is which.
 *
 * Every matcher accepts both spellings, which keeps an old install *working* — but it keeps
 * DISPLAYING the old name for ever, including installs that have logged in since the rename and
 * therefore show both at once. Tolerant matching cannot fix that; only rewriting the stored ids
 * can. So the on-disk state is migrated once, in place, at session start.
 *
 * The rules are deliberately narrow, because this rewrites the file that holds credentials:
 *
 *  - **Only managed families.** A rename candidate must classify as a family this extension
 *    owns, so a user's own `my-account-2` provider is never touched.
 *  - **Never overwrite a canonical key.** If a file already holds `anthropic-2`, a legacy
 *    `anthropic-account-2` in that same file is left exactly where it is. Skipping is per file,
 *    so a half-migrated install can never have one slot's credential land on another's.
 *  - **Credentials move under Pi's own cross-process auth lock**, and the OAuth sidecar is
 *    written first, so the only recoverable copy of a token is never the file left mid-rename.
 *  - **Every write is atomic and every failure is non-fatal.** The matchers still accept the
 *    legacy spelling, so a skipped migration costs nothing but cosmetics — while blocking
 *    session start over a slot's spelling would cost the user their session.
 *  - **Re-running finds nothing and writes nothing.** No file is opened for writing, and no
 *    lock is taken, unless a rename actually applies.
 */
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { mutateProxyAuth } from "./auth-file-transaction.ts";
import { mutateStateFile } from "./state-file-transaction.ts";

/** `<base>-account-<N>`. The base half is captured lazily so `openai-codex-account-2` keeps its base. */
const LEGACY_SLOT_ID = /^(.+?)-account-(\d+)$/;

/** The files this extension owns, or shares with Pi. Reported so a debug log names what moved. */
export type MigratedFile = "auth" | "sidecar" | "models" | "state" | "config";

export interface LegacySlotMigrationPaths {
  /** Pi's credential store. */
  auth: string;
  /** Parent-only OAuth copies held while the child-facing proxy is publishing placeholders. */
  sidecar: string;
  /** Pi's static provider registry. */
  models: string;
  /** This extension's failover state. */
  state: string;
  /** This extension's config. */
  config: string;
}

export interface SlotRename {
  from: string;
  to: string;
}

export interface LegacySlotMigrationResult {
  /** Every rename applied, deduplicated across files. Empty on an already-migrated install. */
  renamed: SlotRename[];
  /** Files actually rewritten. */
  files: MigratedFile[];
  /** Files whose migration failed. The legacy spelling still works, so this is cosmetic. */
  failed: MigratedFile[];
}

/** Whether an id belongs to a family this extension manages. */
export type ManagedSlotPredicate = (id: string) => boolean;

/**
 * `anthropic-account-2` → `anthropic-2`, keeping the slot NUMBER intact: the number is the
 * user's account, and renaming `-account-2` to `-3` would silently point a session at a
 * different subscription. Anything already canonical returns undefined.
 */
export function canonicalSlotId(id: string): string | undefined {
  const match = LEGACY_SLOT_ID.exec(id);
  return match ? `${match[1]}-${match[2]}` : undefined;
}

/**
 * The legacy ids worth renaming out of a set of candidates.
 *
 * A slot id that does not classify as a managed family is somebody else's name — an
 * `openrouter`/`zai` style provider, or a user's own `my-account-2` — and this migration has no
 * business rewriting it.
 */
export function legacySlotRenames(
  ids: Iterable<string>,
  isManagedSlot: ManagedSlotPredicate,
): SlotRename[] {
  const renames = new Map<string, string>();
  for (const id of ids) {
    if (typeof id !== "string" || renames.has(id)) continue;
    const to = canonicalSlotId(id);
    if (!to || !isManagedSlot(id)) continue;
    renames.set(id, to);
  }
  return [...renames].map(([from, to]) => ({ from, to }));
}

/** A bare slot id, or the provider half of a `provider/model` reference. */
function mapSlotId(value: string, renames: ReadonlyMap<string, string>): string {
  const direct = renames.get(value);
  if (direct) return direct;
  const slash = value.indexOf("/");
  if (slash <= 0) return value;
  const provider = renames.get(value.slice(0, slash));
  return provider ? `${provider}${value.slice(slash)}` : value;
}

/**
 * Rewrite object KEYS, bare slot ids, and the provider half of every `provider/model`
 * reference — the three shapes a slot id takes in these files (`usageByProvider` keys,
 * a `fallbacks` entry, `exhaustedUntilByModel["openai-codex-account-2/gpt-5.5"]`).
 *
 * Matching is exact. A slot id embedded in a longer string (a published loopback URL, say) is
 * left alone: those are republished from scratch every session, and a substring rewrite inside
 * a URL is how a migration turns a cosmetic fix into a broken route.
 */
export function renameSlotIdsDeep<T>(value: T, renames: ReadonlyMap<string, string>): T {
  if (renames.size === 0) return value;
  if (typeof value === "string") return mapSlotId(value, renames) as unknown as T;
  if (Array.isArray(value)) {
    return value.map((item) => renameSlotIdsDeep(item, renames)) as unknown as T;
  }
  if (value && typeof value === "object") {
    const next: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      next[mapSlotId(key, renames)] = renameSlotIdsDeep(child, renames);
    }
    return next as unknown as T;
  }
  return value;
}

/** Every id shape a document can hold, so the plan sees keys and values alike. */
function collectSlotIds(value: unknown, into: Set<string>): void {
  if (typeof value === "string") {
    into.add(value);
    const slash = value.indexOf("/");
    if (slash > 0) into.add(value.slice(0, slash));
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectSlotIds(item, into);
    return;
  }
  if (value && typeof value === "object") {
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      into.add(key);
      const slash = key.indexOf("/");
      if (slash > 0) into.add(key.slice(0, slash));
      collectSlotIds(child, into);
    }
  }
}

/** Does any object in this document already hold BOTH spellings as keys? */
function collides(value: unknown, from: string, to: string): boolean {
  if (Array.isArray(value)) return value.some((item) => collides(item, from, to));
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  const rename = new Map([[from, to]]);
  for (const key of Object.keys(record)) {
    const mapped = mapSlotId(key, rename);
    if (mapped !== key && Object.hasOwn(record, mapped)) return true;
  }
  return Object.values(record).some((child) => collides(child, from, to));
}

function hasSlotKey(value: unknown, slot: string): boolean {
  if (Array.isArray(value)) return value.some((item) => hasSlotKey(item, slot));
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  if (Object.keys(record).some((key) => key === slot || key.startsWith(`${slot}/`))) return true;
  return Object.values(record).some((child) => hasSlotKey(child, slot));
}

/**
 * Credentials and their OAuth sidecar represent one account identity. A rename is
 * admitted only when neither half already contains the canonical key. Otherwise
 * both files keep the legacy spelling so a placeholder can never be detached from
 * its OAuth token.
 */
function credentialMigrationPlans(
  auth: unknown,
  sidecar: unknown,
  isManagedSlot: ManagedSlotPredicate,
): { auth: Map<string, string>; sidecar: Map<string, string> } {
  const ids = new Set<string>();
  collectSlotIds(auth, ids);
  collectSlotIds(sidecar, ids);
  const admitted = new Map<string, string>();
  for (const { from, to } of legacySlotRenames(ids, isManagedSlot)) {
    const sourceExists = hasSlotKey(auth, from) || hasSlotKey(sidecar, from);
    const targetExists = hasSlotKey(auth, to) || hasSlotKey(sidecar, to);
    if (!sourceExists || targetExists || collides(auth, from, to) || collides(sidecar, from, to)) continue;
    admitted.set(from, to);
  }
  const restrict = (document: unknown): Map<string, string> => {
    const plan = migrationPlanFor(document, isManagedSlot);
    for (const from of [...plan.keys()]) if (!admitted.has(from)) plan.delete(from);
    return plan;
  };
  return { auth: restrict(auth), sidecar: restrict(sidecar) };
}

/**
 * What this one file needs renamed. A collision drops the rename for the WHOLE file, so a
 * document can never end up half-renamed under two spellings of the same account.
 */
export function migrationPlanFor(
  document: unknown,
  isManagedSlot: ManagedSlotPredicate,
): Map<string, string> {
  const ids = new Set<string>();
  collectSlotIds(document, ids);
  const plan = new Map<string, string>();
  for (const { from, to } of legacySlotRenames(ids, isManagedSlot)) {
    if (collides(document, from, to)) continue;
    plan.set(from, to);
  }
  return plan;
}

function readJson(path: string): unknown {
  if (!existsSync(path)) return undefined;
  try {
    const value = JSON.parse(readFileSync(path, "utf8"));
    return value && typeof value === "object" ? value : undefined;
  } catch {
    return undefined; // A file we cannot parse is a file we must not rewrite.
  }
}

/** Pi writes models.json with two-space indentation; keep its formatting rather than reflowing it. */
function atomicWriteJson(path: string, data: unknown, indent: string): void {
  const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, `${JSON.stringify(data, null, indent)}\n`, {
      encoding: "utf8",
      mode: 0o600,
      flag: "wx",
    });
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
}

/**
 * Rename every surviving `<provider>-account-<N>` slot to `<provider>-<N>` across the files this
 * install owns. Safe to call on every session start: an already-migrated install writes nothing.
 */
export function migrateLegacySlotIds(
  paths: LegacySlotMigrationPaths,
  isManagedSlot: ManagedSlotPredicate,
): LegacySlotMigrationResult {
  const renamed = new Map<string, string>();
  const files: MigratedFile[] = [];
  const failed: MigratedFile[] = [];
  const record = (file: MigratedFile, plan: ReadonlyMap<string, string>) => {
    if (plan.size === 0) return;
    files.push(file);
    for (const [from, to] of plan) renamed.set(from, to);
  };

  // Credentials first, and both credential files in one transaction: auth.json and its OAuth
  // sidecar are two halves of one account, and Pi's own lock is what keeps a concurrent login
  // or token refresh from racing this rewrite.
  const auth = readJson(paths.auth);
  const sidecar = readJson(paths.sidecar);
  const preview = credentialMigrationPlans(auth, sidecar, isManagedSlot);
  const authPreview = preview.auth;
  const sidecarPreview = preview.sidecar;
  if (authPreview.size > 0 || sidecarPreview.size > 0) {
    try {
      let authPlan = new Map<string, string>();
      let sidecarPlan = new Map<string, string>();
      mutateProxyAuth(
        paths.auth,
        paths.sidecar,
        (lockedAuth, lockedSidecar) => {
          // Re-plan against the locked snapshot: the preview above was read without the lock.
          const lockedPlans = credentialMigrationPlans(lockedAuth, lockedSidecar, isManagedSlot);
          authPlan = lockedPlans.auth;
          sidecarPlan = lockedPlans.sidecar;
          return {
            auth: renameSlotIdsDeep(lockedAuth, authPlan),
            sidecar: renameSlotIdsDeep(lockedSidecar, sidecarPlan),
            changed: authPlan.size > 0 || sidecarPlan.size > 0,
          };
        },
        // "shadow" ordering: the sidecar copy is persisted before auth.json is replaced, so an
        // interrupted migration always leaves at least one readable copy of the token.
        "shadow",
      );
      record("auth", authPlan);
      record("sidecar", sidecarPlan);
    } catch {
      failed.push("auth");
    }
  }

  // Pi's static provider registry: what an extension-free `pi -p` child resolves.
  const models = readJson(paths.models);
  const modelsPlan = migrationPlanFor(models, isManagedSlot);
  if (modelsPlan.size > 0) {
    try {
      atomicWriteJson(paths.models, renameSlotIdsDeep(models, modelsPlan), "  ");
      record("models", modelsPlan);
    } catch {
      failed.push("models");
    }
  }

  // Our own files last: derived state and config are the cheapest to lose.
  for (const [file, path] of [
    ["state", paths.state],
    ["config", paths.config],
  ] as ReadonlyArray<readonly [MigratedFile, string]>) {
    const document = readJson(path);
    if (migrationPlanFor(document, isManagedSlot).size === 0) continue;
    try {
      let plan = new Map<string, string>();
      mutateStateFile(path, (disk) => {
        plan = migrationPlanFor(disk, isManagedSlot);
        return renameSlotIdsDeep(disk, plan);
      });
      record(file, plan);
    } catch {
      failed.push(file);
    }
  }

  return {
    renamed: [...renamed].map(([from, to]) => ({ from, to })),
    files,
    failed,
  };
}
