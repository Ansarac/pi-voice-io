/**
 * Voice relay: speech and microphone of the computer you sit at, for pi sessions on other
 * machines.
 *
 * A pi reached over SSH runs on a machine whose speakers and microphone are not yours. With
 * PI_VOICE_TOKEN set, its speak extension sends each line here over the LAN instead (found at
 * the first address of SSH_CONNECTION), and dictate records here. The relay asks the TTS server
 * for the audio and plays it with ffplay. A local pi uses it too while it runs, so lines from
 * every session play one after another instead of over each other.
 *
 *   GET  /health         200 "ok" (checks the token)
 *   GET  /voices         the TTS server's /voices
 *   POST /speak          {"text", "voice"?, "instructions"?}: queued; the response starts
 *                        (200, "started\n") when the audio does and ends when it ends,
 *                        or is an error status with {"error"} if the line fails first.
 *                        A client that disconnects drops its line, or stops it mid-play.
 *                        Lines wait while a recording runs, so the voice is not recorded.
 *   POST /record         records the microphone: one request is one recording. Keep the
 *                        (chunked) request body open; its content is ignored. The response
 *                        starts (200, audio/L16;rate=16000;channels=1, X-Mic: device) when the
 *                        microphone is live and streams raw PCM. Ending the body stops: the
 *                        rest follows and the response ends. Closing the connection cancels.
 *                        409 while another recording runs, 502 {"error"} if it fails before
 *                        any audio; a failure after that destroys the connection. Stops by
 *                        itself after 5 min. A soft chime marks the microphone going live and off.
 *
 * Every request needs "Authorization: Bearer $PI_VOICE_TOKEN". Plain HTTP: the token, the text
 * and the recorded audio cross the LAN in the clear.
 *
 * Run: node relay/relay.ts [--log FILE]   (Node >= 22.18 runs TypeScript as is; --log appends
 *      there instead of printing)
 * Env: PI_VOICE_TOKEN (required), PI_TTS_URL (required), PI_TTS_API_KEY, PI_TTS_MODEL,
 *      PI_TTS_VOICE, PI_VOICE_RELAY_PORT (8766), PI_VOICE_RELAY_HOST (0.0.0.0), PI_VOICE_MIC
 */

import { timingSafeEqual } from "node:crypto";
import { appendFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { type Capture, PLAY_RATE, playerExit, RECORD_RATE, startCapture, startPlayer } from "../src/audio.ts";
import { fetchSpeech, fetchVoices, type Line, MAX_CHARS, ttsConfig } from "../src/tts.ts";

const TOKEN = process.env.PI_VOICE_TOKEN ?? "";
const TTS = ttsConfig();
const PORT = Number(process.env.PI_VOICE_RELAY_PORT || 8766);
const HOST = process.env.PI_VOICE_RELAY_HOST || "0.0.0.0";
const MAX_BODY = 64 * 1024;
const MAX_RECORD_MS = 5 * 60_000;

const logArg = process.argv.indexOf("--log");
const LOG_FILE = logArg > 0 ? process.argv[logArg + 1] : undefined;

function log(...args: unknown[]): void {
	const line = [new Date().toISOString(), ...args].join(" ");
	if (LOG_FILE) appendFileSync(LOG_FILE, `${line}\n`);
	else console.log(line);
}

// Exit 2: a restart would not help (start-hidden.js stops); 1: crashed (restarted).
if (!TOKEN || !TTS.url) {
	log("voice-relay: set PI_VOICE_TOKEN and PI_TTS_URL");
	process.exit(2);
}
process.on("uncaughtException", (error) => {
	log("voice-relay crashed:", error.stack ?? error.message);
	process.exit(1);
});

function authorized(req: IncomingMessage): boolean {
	const given = Buffer.from(req.headers.authorization ?? "");
	const wanted = Buffer.from(`Bearer ${TOKEN}`);
	return given.length === wanted.length && timingSafeEqual(given, wanted);
}

function json(res: ServerResponse, status: number, body: unknown): void {
	if (res.headersSent || res.destroyed) return;
	res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(body));
}

function readBody(req: IncomingMessage): Promise<string> {
	return new Promise((resolve, reject) => {
		let size = 0;
		const chunks: Buffer[] = [];
		req.on("data", (c: Buffer) => {
			size += c.length;
			if (size > MAX_BODY) return req.destroy(new Error("body too large"));
			chunks.push(c);
		});
		req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
		req.on("error", reject);
	});
}

// ── Speech ──────────────────────────────────────────────────────────────────

interface Job {
	line: Line;
	who: string;
	res: ServerResponse;
	abort: AbortController;
}

const queue: Job[] = [];
let busy = false;

/** Plays one job: starts the response with the first audio, ends it when playback ends. */
async function play(job: Job): Promise<void> {
	const { res, abort } = job;
	const pcm = await fetchSpeech(TTS, job.line, abort.signal);
	const player = startPlayer();
	const kill = () => player.kill();
	abort.signal.addEventListener("abort", kill);
	const exited = playerExit(player, () => abort.signal.aborted);
	pcm.on("data", (chunk: Buffer) => {
		if (!res.headersSent) res.writeHead(200, { "Content-Type": "text/plain" }).write("started\n");
		player.stdin?.write(chunk);
	});
	pcm.on("end", () => player.stdin?.end());
	pcm.on("error", () => player.stdin?.end());
	try {
		await exited;
	} finally {
		abort.signal.removeEventListener("abort", kill);
	}
}

async function drain(): Promise<void> {
	if (busy) return;
	busy = true;
	while (queue.length > 0) {
		while (recording) await recording.done;
		const job = queue.shift() as Job;
		if (job.abort.signal.aborted) continue;
		const t0 = Date.now();
		try {
			await play(job);
			if (!job.res.headersSent) json(job.res, 200, { started: false });
			else job.res.end();
			log(job.who, job.abort.signal.aborted ? "stopped" : "played", `${job.line.text.length} chars`, `${Date.now() - t0} ms`);
		} catch (error) {
			const message = (error as Error).message;
			if (job.abort.signal.aborted) log(job.who, "stopped");
			else {
				log(job.who, "failed:", message);
				if (job.res.headersSent) job.res.end(`error ${message}\n`);
				else json(job.res, 502, { error: message });
			}
		}
	}
	busy = false;
}

async function speak(req: IncomingMessage, res: ServerResponse, who: string): Promise<void> {
	let line: Line;
	try {
		const body = JSON.parse(await readBody(req)) as Partial<Line>;
		if (typeof body.text !== "string" || !body.text.trim()) throw new Error("text is required");
		if (body.text.length > MAX_CHARS) throw new Error(`text is longer than ${MAX_CHARS} characters`);
		line = { text: body.text, voice: body.voice, instructions: body.instructions };
	} catch (error) {
		return json(res, 400, { error: (error as Error).message });
	}
	const job: Job = { line, who, res, abort: new AbortController() };
	// "close" also fires after a normal end; only an unfinished response means the client left.
	res.on("close", () => {
		if (!res.writableFinished) job.abort.abort();
	});
	queue.push(job);
	void drain();
}

// ── Recording ───────────────────────────────────────────────────────────────

/** Soft sine notes as PCM, with a little silence so ffplay does not cut the end. */
function notes(freqs: number[], noteMs = 110, gain = 0.1): Buffer {
	const n = Math.round((PLAY_RATE * noteMs) / 1000);
	const pcm = Buffer.alloc((n * freqs.length + PLAY_RATE / 10) * 2);
	freqs.forEach((f, k) => {
		for (let i = 0; i < n; i++) {
			const v = gain * Math.sin((Math.PI * i) / n) * Math.sin((2 * Math.PI * f * i) / PLAY_RATE);
			pcm.writeInt16LE(Math.round(32767 * v), (k * n + i) * 2);
		}
	});
	return pcm;
}
const LIVE_CHIME = notes([659, 880]);
const OFF_CHIME = notes([880, 659]);

function chime(pcm: Buffer): void {
	const player = startPlayer();
	player.on("error", () => undefined);
	player.stdin?.end(pcm);
}

/** The recording in progress; speech lines wait for `done`. */
let recording: { who: string; done: Promise<void> } | undefined;

function record(req: IncomingMessage, res: ServerResponse, who: string): void {
	if (recording) return json(res, 409, { error: `busy: recording for ${recording.who}` });
	let release = () => undefined as void;
	recording = { who, done: new Promise<void>((r) => (release = r)) };
	// A client that vanishes from the network is noticed within seconds, not hours.
	req.socket.setKeepAlive(true, 5000);
	let live = false;
	let bytes = 0;
	let outcome = "cancelled";
	let gone = false;
	const capture: Capture = startCapture({
		live(device) {
			if (gone) return;
			live = true;
			res.writeHead(200, { "Content-Type": `audio/L16;rate=${RECORD_RATE};channels=1`, "X-Mic": encodeURIComponent(device) });
			chime(LIVE_CHIME);
		},
		data(pcm) {
			bytes += pcm.length;
			if (!gone) res.write(pcm);
		},
		end(error) {
			clearTimeout(cap);
			if (gone) outcome = "cancelled";
			else if (error) {
				outcome = `failed: ${error.message}`;
				if (live) res.destroy();
				else json(res, 502, { error: error.message });
			} else {
				if (!live) res.writeHead(200, { "Content-Type": `audio/L16;rate=${RECORD_RATE};channels=1` });
				res.end();
			}
			recording = undefined;
			release();
			if (live) chime(OFF_CHIME);
			log(who, "recording", outcome, `${(bytes / (RECORD_RATE * 2)).toFixed(1)} s`);
		},
	});
	const cap = setTimeout(() => {
		outcome = "stopped at the limit";
		capture.stop();
	}, MAX_RECORD_MS);
	// The end of the request body stops; a closed connection cancels.
	req.on("end", () => {
		if (outcome === "cancelled") outcome = "stopped";
		capture.stop();
	});
	res.on("close", () => {
		if (res.writableFinished) return;
		gone = true;
		capture.kill();
	});
	req.resume();
}

function voices(res: ServerResponse): void {
	fetchVoices(TTS).then(
		(body) => json(res, 200, body),
		(error: Error) => json(res, 502, { error: error.message }),
	);
}

const server = createServer((req, res) => {
	const who = req.socket.remoteAddress?.replace(/^::ffff:/, "") ?? "?";
	if (!authorized(req)) {
		log(who, "unauthorized", req.method, req.url);
		return json(res, 401, { error: "unauthorized" });
	}
	const route = `${req.method} ${req.url?.split("?")[0]}`;
	if (route === "GET /health") return void res.writeHead(200, { "Content-Type": "text/plain" }).end("ok\n");
	if (route === "GET /voices") return voices(res);
	if (route === "POST /speak") return void speak(req, res, who);
	if (route === "POST /record") return record(req, res, who);
	json(res, 404, { error: "not found" });
});

server.on("error", (error) => {
	log("voice-relay:", error.message);
	process.exit(2);
});
server.listen(PORT, HOST, () => log(`voice-relay listening on ${HOST}:${PORT}, TTS ${TTS.url}`));
