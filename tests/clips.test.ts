import assert from "node:assert/strict";
import { test } from "node:test";
import { attachClips, audioProviders, hearsAudio } from "../src/clips.ts";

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
	assert.ok(hearsAudio({ api: "google-generative-ai", provider: "databricks" }));
	assert.ok(hearsAudio({ api: "google-vertex", provider: "google-vertex" }));
	assert.ok(!hearsAudio({ api: "openai-completions", provider: "databricks" }));
	assert.ok(!hearsAudio(undefined));
});

test("audioProviders restricts direct audio to listed providers or disables it", () => {
	assert.equal(audioProviders({}), undefined);

	const onlyDb = audioProviders({ PI_DICTATE_AUDIO_PROVIDERS: "databricks, google " });
	assert.ok(hearsAudio({ api: "google-generative-ai", provider: "databricks" }, onlyDb));
	assert.ok(hearsAudio({ api: "google-generative-ai", provider: "google" }, onlyDb));
	assert.ok(!hearsAudio({ api: "google-generative-ai", provider: "pool" }, onlyDb));
	assert.ok(!hearsAudio({ api: "openai-completions", provider: "databricks" }, onlyDb));
	assert.ok(!hearsAudio({ api: "google-generative-ai" }, onlyDb));

	for (const val of ["", "  ", "none", "off", "OFF"]) {
		const disabled = audioProviders({ PI_DICTATE_AUDIO_PROVIDERS: val });
		assert.ok(!hearsAudio({ api: "google-generative-ai", provider: "databricks" }, disabled));
	}
});
