/**
 * Microphone capture, playback and decoding files with ffmpeg and ffplay, shared by dictate, speak and the relay.
 * Node built-ins only, so the relay runs this file as is (Node >= 22.18 strips the types).
 */

import { type ChildProcess, spawn } from "node:child_process";

/** Capture rate: 16 kHz mono 16-bit, what speech-to-text models expect. */
export const RECORD_RATE = 16_000;
/** Playback rate of `response_format: "pcm"` (OpenAI's convention): 24 kHz mono 16-bit. */
export const PLAY_RATE = 24_000;

const FFMPEG_MISSING = (e: Error) => new Error(`ffmpeg not found (${e.message}); install ffmpeg`);

let micCache: string | undefined;

/** Lists DirectShow inputs; dshow has no default device, so the first audio input is taken. */
function firstDshowInput(): Promise<string> {
	return new Promise((resolve, reject) => {
		const list = spawn("ffmpeg", ["-hide_banner", "-nostdin", "-list_devices", "true", "-f", "dshow", "-i", "dummy"], {
			windowsHide: true,
		});
		let out = "";
		list.stderr.on("data", (d) => (out += d));
		list.once("error", (e) => reject(FFMPEG_MISSING(e)));
		list.once("close", () => {
			const name = /"([^"]+)" \(audio\)/.exec(out)?.[1];
			if (!name) return reject(new Error("no microphone found (ffmpeg lists no DirectShow audio input)"));
			resolve(name);
		});
	});
}

/** The microphone: PI_VOICE_MIC, else the platform's default (Windows: the first audio input). */
export async function microphone(): Promise<string> {
	const fixed = process.env.PI_VOICE_MIC || micCache;
	if (fixed) return fixed;
	if (process.platform === "win32") return (micCache = await firstDshowInput());
	if (process.platform === "darwin") return "0";
	return "default";
}

/** ffmpeg input arguments for `device` on this platform. */
export function inputArgs(device: string): string[] {
	// 50 ms buffers: a smooth level meter, and the last words arrive ~0.3 s after "q" (default 500 ms: ~0.8 s).
	if (process.platform === "win32") return ["-f", "dshow", "-audio_buffer_size", "50", "-i", `audio=${device}`];
	if (process.platform === "darwin") return ["-f", "avfoundation", "-i", `:${device}`];
	if (process.platform === "linux") return ["-f", "pulse", "-i", device];
	throw new Error(`recording is not supported on ${process.platform}`);
}

/** Where a capture delivers: `live` once the microphone delivers audio, then PCM, then `end`. */
export interface Sink {
	live(device: string): void;
	data(pcm: Buffer): void;
	/** After `stop` (the buffered audio came first), a failure, or `kill`. */
	end(error?: Error): void;
}

export interface Capture {
	/** Finish: the audio still buffered follows, then `end`. */
	stop(): void;
	/** Cancel: drops what is buffered. */
	kill(): void;
}

/** Records the microphone as raw 16 kHz mono PCM. `stop` may come before ffmpeg runs. */
export function startCapture(sink: Sink): Capture {
	let stopped = false;
	let killed = false;
	let child: ChildProcess | undefined;
	// "q" makes ffmpeg flush what it has; a kill drops it.
	const quit = () => {
		if (child && child.exitCode === null && child.stdin?.writable) child.stdin.end("q");
	};
	void (async () => {
		let device: string;
		try {
			device = await microphone();
		} catch (error) {
			return sink.end(error as Error);
		}
		if (killed || stopped) return sink.end();
		let args: string[];
		try {
			args = inputArgs(device);
		} catch (error) {
			return sink.end(error as Error);
		}
		const ffmpeg = spawn(
			"ffmpeg",
			["-hide_banner", "-loglevel", "error", ...args, "-ac", "1", "-ar", String(RECORD_RATE), "-flush_packets", "1",
				"-f", "s16le", "-"],
			{ windowsHide: true },
		);
		child = ffmpeg;
		let stderr = "";
		let live = false;
		ffmpeg.stderr.on("data", (d) => (stderr = (stderr + d).slice(-4096)));
		ffmpeg.stdin.on("error", () => undefined);
		ffmpeg.stdout.on("data", (pcm: Buffer) => {
			if (!live) sink.live(device);
			live = true;
			sink.data(pcm);
		});
		ffmpeg.once("error", (e) => sink.end(FFMPEG_MISSING(e)));
		ffmpeg.once("close", (code, signal) => {
			if (code === 0 || signal || killed) return sink.end();
			micCache = undefined; // another headset, perhaps: list the inputs again next time
			sink.end(new Error(stderr.trim().split("\n").at(-1) || `ffmpeg exited ${code}`));
		});
		if (stopped) quit();
	})();
	return {
		stop() {
			stopped = true;
			quit();
		},
		kill() {
			killed = true;
			child?.kill();
		},
	};
}

/** ffplay reading raw PCM at `rate` from stdin. */
export function startPlayer(rate = PLAY_RATE): ChildProcess {
	const player = spawn(
		"ffplay",
		["-nodisp", "-autoexit", "-loglevel", "error", "-f", "s16le", "-sample_rate", String(rate), "-i", "-"],
		{ stdio: ["pipe", "ignore", "pipe"], windowsHide: true },
	);
	player.stdin?.on("error", () => undefined);
	return player;
}

/** Waits for a player to exit: resolves on success or a kill, rejects with ffplay's error. */
export function playerExit(player: ChildProcess, aborted: () => boolean): Promise<void> {
	let stderr = "";
	player.stderr?.on("data", (d) => (stderr = (stderr + d).slice(-500)));
	return new Promise((resolve, reject) => {
		player.once("error", (e) => reject(new Error(`ffplay not found (${e.message}); install ffmpeg`)));
		player.once("exit", (code, signal) =>
			code === 0 || signal || aborted() ? resolve() : reject(new Error(stderr.trim() || `ffplay exited ${code}`)),
		);
	});
}

/** RMS level in dBFS of 16-bit samples, from byte `offset` (a chunk may split a sample). */
export function rmsLevel(pcm: Buffer, offset = 0): number {
	let sum = 0;
	let n = 0;
	for (let i = offset; i + 1 < pcm.length; i += 2, n++) sum += (pcm.readInt16LE(i) / 32768) ** 2;
	return n && sum ? Math.max(-100, 10 * Math.log10(sum / n)) : -100;
}

/** Decodes any file ffmpeg reads (audio, or the audio track of a video) into 16 kHz mono PCM. */
export function decodeFile(path: string, signal?: AbortSignal): Promise<Buffer> {
	return new Promise((resolve, reject) => {
		const ffmpeg = spawn(
			"ffmpeg",
			["-hide_banner", "-loglevel", "error", "-nostdin", "-i", path, "-vn", "-ac", "1", "-ar", String(RECORD_RATE),
				"-f", "s16le", "-"],
			{ stdio: ["ignore", "pipe", "pipe"], windowsHide: true, signal },
		);
		const chunks: Buffer[] = [];
		let stderr = "";
		ffmpeg.stdout.on("data", (pcm: Buffer) => chunks.push(pcm));
		ffmpeg.stderr.on("data", (d) => (stderr = (stderr + d).slice(-4096)));
		ffmpeg.once("error", (e: NodeJS.ErrnoException) => reject(e.code === "ENOENT" ? FFMPEG_MISSING(e) : e));
		ffmpeg.once("close", (code) =>
			code === 0
				? resolve(Buffer.concat(chunks))
				: reject(new Error(stderr.trim().split("\n").at(-1) || `ffmpeg exited ${code}`)),
		);
	});
}

/**
 * Splits 16-bit PCM into pieces of at most `maxSecs`. Each cut falls in the quietest 100 ms of
 * the last `searchSecs` before the limit, so that it rarely splits a word.
 */
export function splitPcm(pcm: Buffer, maxSecs: number, searchSecs = 30, rate = RECORD_RATE): Buffer[] {
	const perSec = rate * 2;
	const max = Math.floor(maxSecs * perSec) & ~1;
	const frame = Math.floor(perSec / 10) & ~1;
	const pieces: Buffer[] = [];
	let start = 0;
	while (pcm.length - start > max) {
		const limit = start + max;
		const earliest = Math.max(start + frame, limit - searchSecs * perSec);
		let cut = limit;
		let quietest = Infinity;
		// From the limit backwards: on a tie the later cut wins, giving longer pieces.
		for (let end = limit; end - frame >= earliest; end -= frame) {
			const level = rmsLevel(pcm.subarray(end - frame, end));
			if (level < quietest) {
				quietest = level;
				cut = end - (frame / 2 & ~1);
			}
		}
		pieces.push(pcm.subarray(start, cut));
		start = cut;
	}
	pieces.push(pcm.subarray(start));
	return pieces;
}

/** A WAV file around 16-bit mono PCM. */
export function wav(pcm: Buffer, rate = RECORD_RATE): Buffer {
	const data = pcm.subarray(0, pcm.length & ~1);
	const h = Buffer.alloc(44);
	h.write("RIFF", 0);
	h.writeUInt32LE(36 + data.length, 4);
	h.write("WAVEfmt ", 8);
	h.writeUInt32LE(16, 16);
	h.writeUInt16LE(1, 20); // PCM
	h.writeUInt16LE(1, 22); // mono
	h.writeUInt32LE(rate, 24);
	h.writeUInt32LE(rate * 2, 28);
	h.writeUInt16LE(2, 32);
	h.writeUInt16LE(16, 34);
	h.write("data", 36);
	h.writeUInt32LE(data.length, 40);
	return Buffer.concat([h, data]);
}
