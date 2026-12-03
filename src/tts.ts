/**
 * Client of an OpenAI-compatible text-to-speech server (POST /audio/speech), shared by speak
 * and the relay. Node built-ins only, so the relay runs this file as is.
 */

import { Readable } from "node:stream";

export interface Line {
	text: string;
	voice?: string;
	instructions?: string;
}

export interface TtsConfig {
	/** Base URL including the API version, e.g. http://localhost:8765/v1. */
	url?: string;
	apiKey?: string;
	model?: string;
	voice?: string;
}

export interface Voices {
	default_voice?: string;
	voices: { id: string; native_language?: string; description?: string }[];
}

export const MAX_CHARS = 4096;

/** A base URL without a trailing slash; `/v1` is added when the URL has no path. */
export function apiBase(url: string | undefined): string | undefined {
	if (!url) return undefined;
	const base = url.replace(/\/+$/, "");
	try {
		return new URL(base).pathname === "/" ? `${base}/v1` : base;
	} catch {
		return base;
	}
}

export function ttsConfig(env: NodeJS.ProcessEnv = process.env): TtsConfig {
	return {
		url: apiBase(env.PI_TTS_URL),
		apiKey: env.PI_TTS_API_KEY || undefined,
		model: env.PI_TTS_MODEL || undefined,
		voice: env.PI_TTS_VOICE || undefined,
	};
}

export const NO_TTS_URL = "PI_TTS_URL is not set: set it to an OpenAI-compatible TTS server, e.g. http://localhost:8765/v1";

function headers(config: TtsConfig): Record<string, string> {
	return {
		"Content-Type": "application/json",
		...(config.apiKey ? { Authorization: `Bearer ${config.apiKey}` } : {}),
	};
}

async function errorDetail(response: Response): Promise<string> {
	const text = await response.text().catch(() => "");
	try {
		const body = JSON.parse(text);
		const detail = body.detail ?? body.error?.message ?? body.error;
		if (typeof detail === "string") return detail;
	} catch {}
	return text.slice(0, 300);
}

function unreachable(config: TtsConfig, error: unknown): Error {
	const cause = (error as { cause?: { message?: string } }).cause?.message;
	return new Error(`TTS server ${config.url} unreachable: ${cause ?? (error as Error).message}`);
}

/** Asks for a line as raw 24 kHz 16-bit mono PCM and resolves with the audio as it streams. */
export async function fetchSpeech(config: TtsConfig, line: Line, signal: AbortSignal): Promise<Readable> {
	if (!config.url) throw new Error(NO_TTS_URL);
	const voice = line.voice ?? config.voice;
	let response: Response;
	try {
		response = await fetch(`${config.url}/audio/speech`, {
			method: "POST",
			headers: headers(config),
			body: JSON.stringify({
				input: line.text,
				response_format: "pcm",
				...(config.model ? { model: config.model } : {}),
				...(voice ? { voice } : {}),
				...(line.instructions ? { instructions: line.instructions } : {}),
			}),
			signal,
		});
	} catch (error) {
		if (signal.aborted) throw error;
		throw unreachable(config, error);
	}
	if (!response.ok || !response.body)
		throw new Error(`TTS server HTTP ${response.status}: ${await errorDetail(response)}`);
	return Readable.fromWeb(response.body as import("node:stream/web").ReadableStream);
}

/** The server's voices (GET /voices, which OpenAI itself does not have). */
export async function fetchVoices(config: TtsConfig): Promise<Voices> {
	if (!config.url) throw new Error(NO_TTS_URL);
	let response: Response;
	try {
		response = await fetch(`${config.url}/voices`, { headers: headers(config), signal: AbortSignal.timeout(5000) });
	} catch (error) {
		throw unreachable(config, error);
	}
	if (response.status === 404) throw new Error("the TTS server does not list its voices (no GET /voices)");
	if (!response.ok) throw new Error(`TTS server HTTP ${response.status}: ${await errorDetail(response)}`);
	return (await response.json()) as Voices;
}
