import assert from "node:assert/strict";
import { test } from "node:test";
import { attachClips, hearsAudio } from "../src/clips.ts";

test("attachClips adds each placeholder's clip to its user message", () => {
	const contents = [
		{ role: "user", parts: [{ text: "hi [voice message 0123abcd, 3 s]" }] },
		{ role: "model", parts: [{ text: "[voice message 0123abcd, 3 s]" }] },
		{ role: "user", parts: [{ text: "[voice message ffffffff, 1 s]" }] },
	];
	const n = attachClips(contents, new Map([["0123abcd", "QUJD"]]));
	assert.equal(n, 1);
	assert.deepEqual(contents[0].parts[1], { inlineData: { mimeType: "audio/wav", data: "QUJD" } });
	assert.equal(contents[1].parts.length, 1);
	assert.equal(contents[2].parts.length, 1);
	// A second pass does not attach twice.
	assert.equal(attachClips(contents, new Map([["0123abcd", "QUJD"]])), 0);
});

test("hearsAudio: native Gemini APIs only", () => {
	assert.ok(hearsAudio({ api: "google-generative-ai" }));
	assert.ok(!hearsAudio({ api: "openai-completions" }));
	assert.ok(!hearsAudio(undefined));
});
