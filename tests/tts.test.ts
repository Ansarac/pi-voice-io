import assert from "node:assert/strict";
import { test } from "node:test";
import { apiBase, fetchSpeech, fetchVoices, ttsConfig } from "../src/tts.ts";
import { fakeServer } from "./helpers.ts";

test("apiBase adds /v1 only to a URL without a path", () => {
	assert.equal(apiBase("http://h:8765"), "http://h:8765/v1");
	assert.equal(apiBase("http://h:8765/"), "http://h:8765/v1");
	assert.equal(apiBase("https://api.openai.com/v1/"), "https://api.openai.com/v1");
	assert.equal(apiBase("http://h/gateway/openai"), "http://h/gateway/openai");
	assert.equal(apiBase(undefined), undefined);
});

test("fetchSpeech posts an OpenAI speech request and streams the PCM", async () => {
	const server = await fakeServer((_req, res) => {
		res.writeHead(200, { "Content-Type": "audio/pcm" });
		res.write(Buffer.alloc(10, 1));
		res.end(Buffer.alloc(6, 2));
	});
	try {
		const config = ttsConfig({ PI_TTS_URL: server.url, PI_TTS_API_KEY: "k", PI_TTS_MODEL: "tts-1", PI_TTS_VOICE: "Ryan" });
		const pcm = await fetchSpeech(config, { text: "hello", instructions: "calm" }, new AbortController().signal);
		const chunks: Buffer[] = [];
		for await (const c of pcm) chunks.push(c as Buffer);
		assert.equal(Buffer.concat(chunks).length, 16);
		const [req] = server.received;
		assert.equal(req.url, "/v1/audio/speech");
		assert.equal(req.headers.authorization, "Bearer k");
		assert.deepEqual(JSON.parse(req.body.toString()), {
			input: "hello",
			response_format: "pcm",
			model: "tts-1",
			voice: "Ryan",
			instructions: "calm",
		});
	} finally {
		await server.close();
	}
});

test("fetchSpeech reports the server's error detail", async () => {
	const server = await fakeServer((_req, res) => {
		res.writeHead(400, { "Content-Type": "application/json" }).end(JSON.stringify({ detail: "Unknown voice 'x'" }));
	});
	try {
		await assert.rejects(
			fetchSpeech(ttsConfig({ PI_TTS_URL: server.url }), { text: "a", voice: "x" }, new AbortController().signal),
			/HTTP 400: Unknown voice 'x'/,
		);
	} finally {
		await server.close();
	}
});

test("fetchVoices explains a server without GET /voices", async () => {
	const server = await fakeServer((_req, res) => res.writeHead(404).end());
	try {
		await assert.rejects(fetchVoices(ttsConfig({ PI_TTS_URL: server.url })), /does not list its voices/);
	} finally {
		await server.close();
	}
});
