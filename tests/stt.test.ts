import assert from "node:assert/strict";
import { test } from "node:test";
import { compareClip } from "../scripts/compare-stt.ts";
import { type Registry, sttConfig, transcribe } from "../src/stt.ts";
import { fakeServer } from "./helpers.ts";

const audio = Buffer.alloc(64);
const signal = () => new AbortController().signal;
const noRegistry: Registry = {
	find: () => undefined,
	getApiKeyAndHeaders: async () => ({ ok: false, error: "unused" }),
};

test("sttConfig: PI_STT_URL selects the OpenAI backend, whisper-1 by default", () => {
	assert.equal(sttConfig({ PI_STT_URL: "http://h:8000" }).model, "whisper-1");
	assert.equal(sttConfig({ PI_STT_URL: "http://h:8000" }).url, "http://h:8000/v1");
	assert.equal(sttConfig({}).model, undefined);
	assert.equal(sttConfig({ PI_STT_MODEL: "google/gemini-x" }).url, undefined);
});

test("OpenAI backend posts multipart audio and returns the text", async () => {
	const server = await fakeServer((_req, res) => {
		res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ text: " hello world " }));
	});
	try {
		const config = sttConfig({ PI_STT_URL: server.url, PI_STT_API_KEY: "k", PI_STT_LANGUAGE: "en" });
		const result = await transcribe(config, audio, signal(), noRegistry);
		assert.deepEqual(result, { text: "hello world", model: "whisper-1" });
		const [req] = server.received;
		assert.equal(req.url, "/v1/audio/transcriptions");
		assert.equal(req.headers.authorization, "Bearer k");
		const body = req.body.toString("latin1");
		assert.match(body, /name="model"\r\n\r\nwhisper-1/);
		assert.match(body, /name="language"\r\n\r\nen/);
		assert.match(body, /name="file"; filename="speech.wav"/);
	} finally {
		await server.close();
	}
});

function geminiRegistry(baseUrl: string, auth: { apiKey?: string; headers?: Record<string, string> }): Registry {
	return {
		find: (provider, id) =>
			provider === "gw" ? ({ id, provider, api: "google-generative-ai", baseUrl } as never) : undefined,
		getApiKeyAndHeaders: async () => ({ ok: true, ...auth }),
	};
}

const answer = (text: string) => JSON.stringify({ candidates: [{ content: { parts: [{ text }] } }] });

test("Gemini backend uses pi's base URL and Authorization header when the provider sets one", async () => {
	const server = await fakeServer((_req, res) => {
		res.writeHead(200, { "Content-Type": "application/json" }).end(
			JSON.stringify({
				candidates: [{ content: { parts: [{ text: "thinking", thought: true }, { text: "hello main.c" }] } }],
			}),
		);
	});
	try {
		const registry = geminiRegistry(`${server.url}/gemini/v1beta`, {
			apiKey: "k",
			headers: { Authorization: "Bearer k" },
		});
		const config = sttConfig({ PI_STT_MODEL: "gw/models.gemini-x", PI_STT_THINKING: "low" });
		const result = await transcribe(config, audio, signal(), registry);
		assert.equal(result.text, "hello main.c");
		const [req] = server.received;
		assert.equal(req.url, "/gemini/v1beta/models/models.gemini-x:generateContent");
		assert.equal(req.headers.authorization, "Bearer k");
		assert.equal(req.headers["x-goog-api-key"], undefined);
		const body = JSON.parse(req.body.toString());
		assert.equal(body.generationConfig.thinkingConfig.thinkingLevel, "low");
		assert.equal(body.contents[0].parts[1].inlineData.mimeType, "audio/wav");
	} finally {
		await server.close();
	}
});

test("Gemini backend sends the key as x-goog-api-key without an Authorization header", async () => {
	const server = await fakeServer((_req, res) => {
		res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ candidates: [] }));
	});
	try {
		const registry = geminiRegistry(server.url, { apiKey: "k" });
		await transcribe(sttConfig({ PI_STT_MODEL: "gw/g" }), audio, signal(), registry);
		assert.equal(server.received[0].headers["x-goog-api-key"], "k");
	} finally {
		await server.close();
	}
});

test("Gemini prompt and candidate blocks are errors, not silence or partial transcripts", async () => {
	const server = await fakeServer((req, res) => {
		const payload = req.url?.includes("/prompt")
			? { promptFeedback: { blockReason: "SAFETY" } }
			: { candidates: [{ finishReason: "SAFETY", content: { parts: [{ text: "partial" }] } }] };
		res.end(JSON.stringify(payload));
	});
	try {
		const registry = geminiRegistry(server.url, {});
		for (const model of ["gw/prompt", "gw/candidate"]) {
			await assert.rejects(transcribe({ model }, audio, signal(), registry), /blocked \(SAFETY\)/);
		}
	} finally {
		await server.close();
	}
});

test("Gemini policy blocks and abnormal finishes never return partial text", async () => {
	const server = await fakeServer((req, res) => {
		const finishReason = req.url?.split("/").at(-1)?.split(":")[0];
		res.end(JSON.stringify({ candidates: [{ finishReason, content: { parts: [{ text: "partial" }] } }] }));
	});
	try {
		const registry = geminiRegistry(server.url, {});
		for (const reason of ["PROHIBITED_CONTENT", "BLOCKLIST", "SPII", "RECITATION"]) {
			await assert.rejects(transcribe({ model: `gw/${reason}` }, audio, signal(), registry), {
				message: `blocked (${reason})`,
			});
		}
		await assert.rejects(transcribe({ model: "gw/MAX_TOKENS" }, audio, signal(), registry), {
			message: "incomplete transcription (MAX_TOKENS)",
		});
	} finally {
		await server.close();
	}
});

test("a blocked candidate triggers the configured fallback once, but a silent STOP does not", async () => {
	const server = await fakeServer((req, res) => {
		const finishReason = req.url?.includes("/blocked") ? "SAFETY" : "STOP";
		res.end(JSON.stringify({ candidates: [{ finishReason }] }));
	});
	try {
		const registry = geminiRegistry(server.url, {});
		const fallback = "gw/backup";
		const result = await transcribe({ model: "gw/blocked", fallback }, audio, signal(), registry);
		assert.deepEqual(result, { model: fallback, text: "", note: "blocked failed: blocked (SAFETY)" });
		const silent = await transcribe({ model: "gw/quiet", fallback }, audio, signal(), registry);
		assert.deepEqual(silent, { model: "gw/quiet", text: "" });
		assert.equal(server.received.length, 3);
	} finally {
		await server.close();
	}
});

test("the comparison interleaves the same clip, counts blocks and exact text, and preserves missing usage", async () => {
	const server = await fakeServer((req, res) => {
		if (req.url?.includes("/a:")) res.end(JSON.stringify({ candidates: [{ finishReason: "SAFETY" }] }));
		else res.end(JSON.stringify({
			candidates: [{ content: { parts: [{ text: "请打开 main.c" }] } }],
			usageMetadata: { thoughtsTokenCount: 0 },
		}));
	});
	try {
		const rows = await compareClip(geminiRegistry(server.url, {}), ["gw/a", "gw/b"], audio, "请打开 main.c", 2);
		assert.deepEqual(rows.map((r) => [r.blocks, r.exact, r.thinkingTokens]), [[2, 0, [null, null]], [0, 2, [0, 0]]]);
		assert.deepEqual(server.received.map((r) => r.url), ["a", "b", "a", "b"].map((m) => `/models/${m}:generateContent`));
		for (const req of server.received) {
			const body = JSON.parse(req.body.toString());
			assert.equal(body.generationConfig.thinkingConfig.thinkingLevel, "low");
			assert.equal(body.contents[0].parts[1].inlineData.data, audio.toString("base64"));
		}
		assert.ok(rows.every((r) => r.latencyMs.length === 2));
		assert.doesNotMatch(JSON.stringify(rows), /main\.c/);
	} finally {
		await server.close();
	}
});

test("the fallback runs once when the model fails, and both failures are reported", async () => {
	const server = await fakeServer((req, res) => {
		if (req.url?.includes("/bad")) res.writeHead(500).end(JSON.stringify({ error: { message: "overloaded" } }));
		else res.writeHead(200).end(answer("ok"));
	});
	try {
		const registry = geminiRegistry(server.url, { apiKey: "k" });
		const result = await transcribe(
			sttConfig({ PI_STT_MODEL: "gw/bad", PI_STT_FALLBACK_MODEL: "gw/good" }),
			audio,
			signal(),
			registry,
		);
		assert.equal(result.text, "ok");
		assert.equal(result.model, "gw/good");
		assert.match(result.note ?? "", /bad failed: HTTP 500: overloaded/);
		await assert.rejects(
			transcribe(sttConfig({ PI_STT_MODEL: "gw/bad", PI_STT_FALLBACK_MODEL: "gw/bad2" }), audio, signal(), registry),
			/bad failed: .*; bad2 failed/,
		);
	} finally {
		await server.close();
	}
});

test("a pi model that is not native Gemini is refused with a hint", async () => {
	const registry: Registry = {
		find: (provider, id) => ({ id, provider, api: "openai-completions" }) as never,
		getApiKeyAndHeaders: async () => ({ ok: true }),
	};
	await assert.rejects(
		transcribe(sttConfig({ PI_STT_MODEL: "x/gpt" }), audio, signal(), registry),
		/needs a google-generative-ai model, or PI_STT_URL/,
	);
	await assert.rejects(transcribe(sttConfig({}), audio, signal(), registry), /No speech-to-text configured/);
});
