import assert from "node:assert/strict";
import test from "node:test";
import { anthropicModelDef, rememberHostAnthropicModels } from "../index.ts";

test("numbered Anthropic slots take metadata from the host registry, not a stale pi-ai copy", () => {
	const id = "claude-test-host-only-9-9";
	// Unknown to the resolved pi-ai catalog: falls back to the generic 200k default.
	assert.equal(anthropicModelDef(id, "anthropic-2").contextWindow, 200000);
	rememberHostAnthropicModels([
		{ id, provider: "anthropic", api: "anthropic-messages", contextWindow: 1_000_000, maxTokens: 128_000 },
		{ id: "other", provider: "anthropic-2", contextWindow: 5 },
	]);
	const def = anthropicModelDef(id, "anthropic-2");
	assert.equal(def.provider, "anthropic-2");
	assert.equal(def.contextWindow, 1_000_000);
	assert.equal(def.maxTokens, 128_000);
	assert.equal(anthropicModelDef("other", "anthropic-3").contextWindow, 200000);
});
