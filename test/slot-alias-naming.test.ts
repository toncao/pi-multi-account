/**
 * Slot alias naming (local fork).
 *
 * Numbered rotation slots are named `<base>-<n>` (`anthropic-2`), not
 * `<base>-account-<n>`. The short form is what `slotId()` emits, what `/login`
 * offers, and what a `fallbackModels` entry in `settings.json` has to name.
 *
 * Parsing stays deliberately tolerant of the historical `-account-N` spelling:
 * an `auth.json`, `models.json`, or `provider-failover-state.json` written by
 * the upstream naming must keep working instead of silently dropping a
 * logged-in account out of the rotation. Emission is short-form only, so a
 * legacy id is recognised but never minted.
 *
 * Ownership is still checked against managed family bases before destructive
 * operations; an unrelated custom provider may legitimately end in `-<digits>`.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { needsChildFacingApiKey, proxyFamilyFor } from "../slot-proxy.ts";
import { usageFamily } from "../usage.ts";
import { normalizeGroup } from "../provider-priority.ts";
import { isManagedAliasSlot } from "../index.ts";

const SHORT_TO_LEGACY: ReadonlyArray<readonly [string, string, string]> = [
	// [short slot id, legacy slot id, base provider]
	["anthropic-2", "anthropic-account-2", "anthropic"],
	["openai-codex-4", "openai-codex-account-4", "openai-codex"],
	["kimi-coding-2", "kimi-coding-account-2", "kimi-coding"],
	["cursor-2", "cursor-account-2", "cursor"],
	["ollama-2", "ollama-account-2", "ollama"],
	["alibaba-3", "alibaba-account-3", "alibaba"],
];

test("a numbered slot collapses to its base group in both spellings", () => {
	for (const [short, legacy, base] of SHORT_TO_LEGACY) {
		assert.equal(normalizeGroup(short), normalizeGroup(base), `${short} must group as ${base}`);
		assert.equal(normalizeGroup(legacy), normalizeGroup(base), `${legacy} must still group as ${base}`);
	}
});

test("usage tracking recognises a numbered slot in both spellings", () => {
	for (const [short, legacy, base] of SHORT_TO_LEGACY) {
		const family = usageFamily(base);
		assert.equal(usageFamily(short), family, `${short} must report the ${base} usage family`);
		assert.equal(usageFamily(legacy), family, `${legacy} must still report the ${base} usage family`);
	}
});

test("the child-facing proxy routes a numbered slot in both spellings", () => {
	assert.equal(proxyFamilyFor("anthropic-2"), "anthropic");
	assert.equal(proxyFamilyFor("anthropic-account-2"), "anthropic");
	assert.equal(proxyFamilyFor("openai-codex-4"), "codex");
	assert.equal(proxyFamilyFor("openai-codex-account-4"), "codex");
	assert.equal(needsChildFacingApiKey("anthropic-2"), true);
	assert.equal(needsChildFacingApiKey("anthropic-account-2"), true);
});

test("destructive alias ownership excludes unrelated numbered providers", () => {
	for (const [short, legacy] of SHORT_TO_LEGACY) {
		assert.equal(isManagedAliasSlot(short), true, `${short} is extension-owned`);
		assert.equal(isManagedAliasSlot(legacy), true, `${legacy} remains extension-owned`);
	}
	assert.equal(isManagedAliasSlot("custom-gateway-2"), false);
	assert.equal(isManagedAliasSlot("openrouter-2"), false);
	assert.equal(isManagedAliasSlot("qwen-token-plan-2", "bluebox-qwen"), false);
	assert.equal(isManagedAliasSlot("bluebox-qwen-2", "bluebox-qwen"), true);
});

test("a base provider is never mistaken for a numbered slot", () => {
	for (const base of ["anthropic", "openai-codex", "kimi-coding", "cursor", "ollama", "alibaba"]) {
		assert.equal(needsChildFacingApiKey(base), false, `${base} is the base account, not a slot`);
		assert.equal(normalizeGroup(base), normalizeGroup(base));
	}
	// Unrelated per-token providers keep their own identity.
	assert.equal(proxyFamilyFor("openrouter"), undefined);
	assert.equal(usageFamily("openrouter"), undefined);
});
