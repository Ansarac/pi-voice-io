import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { fakeServer } from "./helpers.ts";

const RELAY = fileURLToPath(new URL("../relay/relay.ts", import.meta.url));
const TOKEN = "test-token";
const PORT = 18766 + Math.floor(Math.random() * 1000);
const BASE = `http://127.0.0.1:${PORT}`;
let relay: ChildProcess;
let tts: Awaited<ReturnType<typeof fakeServer>>;

before(async () => {
	tts = await fakeServer((req, res) => {
		if (req.url === "/v1/voices")
			res.writeHead(200, { "Content-Type": "application/json" }).end(
				JSON.stringify({ default_voice: "A", voices: [{ id: "A" }] }),
			);
		else res.writeHead(404).end();
	});
	relay = spawn(process.execPath, [RELAY], {
		env: {
			...process.env,
			PI_VOICE_TOKEN: TOKEN,
			PI_TTS_URL: tts.url,
			PI_VOICE_RELAY_PORT: String(PORT),
			PI_VOICE_RELAY_HOST: "127.0.0.1",
		},
		stdio: ["ignore", "pipe", "inherit"],
	});
	await new Promise<void>((resolve, reject) => {
		relay.stdout?.on("data", (d) => String(d).includes("listening") && resolve());
		relay.once("exit", (code) => reject(new Error(`relay exited ${code}`)));
	});
});

after(async () => {
	relay.kill();
	await tts.close();
});

const auth = { Authorization: `Bearer ${TOKEN}` };

test("the relay refuses requests without the token", async () => {
	const res = await fetch(`${BASE}/health`, { headers: { Authorization: "Bearer wrong" } });
	assert.equal(res.status, 401);
});

test("GET /health answers ok", async () => {
	const res = await fetch(`${BASE}/health`, { headers: auth });
	assert.equal(res.status, 200);
	assert.equal(await res.text(), "ok\n");
});

test("GET /voices passes the TTS server's voices through", async () => {
	const res = await fetch(`${BASE}/voices`, { headers: auth });
	assert.deepEqual(await res.json(), { default_voice: "A", voices: [{ id: "A" }] });
});

test("POST /speak validates the line", async () => {
	const res = await fetch(`${BASE}/speak`, { method: "POST", headers: auth, body: JSON.stringify({ text: " " }) });
	assert.equal(res.status, 400);
	assert.deepEqual(await res.json(), { error: "text is required" });
});

test("unknown routes are 404", async () => {
	assert.equal((await fetch(`${BASE}/nope`, { headers: auth })).status, 404);
});

test("the relay exits with 2 without its configuration", async () => {
	const child = spawn(process.execPath, [RELAY], {
		env: { ...process.env, PI_VOICE_TOKEN: "", PI_TTS_URL: "" },
		stdio: "ignore",
	});
	const code = await new Promise((resolve) => child.once("exit", resolve));
	assert.equal(code, 2);
});
