/**
 * Speech to text, with one of two backends:
 *
 * - a Gemini model configured in pi (`PI_STT_MODEL=provider/model-id`, api
 *   `google-generative-ai`): the native generateContent with the audio as inlineData, using
 *   pi's base URL, headers and key for that provider. Works with Google AI Studio and with
 *   Gemini behind a gateway (e.g. Databricks), whose OpenAI-style routes often refuse audio;
 * - an OpenAI-compatible POST /audio/transcriptions (`PI_STT_URL`): OpenAI, Groq, or a local
 *   whisper server (speaches, faster-whisper-server, whisper.cpp, LocalAI, vLLM).
 */

import type { Api, Model } from "@earendil-works/pi-ai";
import { apiBase } from "./tts.ts";

/** The part of pi's model registry used here (ctx.modelRegistry). */
export interface Registry {
	find(provider: string, modelId: string): Model<Api> | undefined;
	getApiKeyAndHeaders(
		model: Model<Api>,
	): Promise<
		| { ok: true; apiKey?: string; headers?: Record<string, string | null>; baseUrl?: string }
		| { ok: false; error: string }
	>;
}

export interface SttConfig {
	/** OpenAI-compatible base URL; unset means the models are pi Gemini models. */
	url?: string;
	apiKey?: string;
	model?: string;
	fallback?: string;
	language?: string;
	prompt?: string;
	thinking?: string;
}

const GEMINI_PROMPT =
	"Transcribe the speech verbatim. Return only the transcript, no commentary; " +
	"return nothing if there is no speech. The speaker may mix languages; " +
	"keep each word in the language spoken. Write code identifiers, file names and " +
	"technical terms as they would be typed (e.g. main.c, UART).";

const GOOGLE_BASE = "https://generativelanguage.googleapis.com/v1beta";

export function sttConfig(env: NodeJS.ProcessEnv = process.env): SttConfig {
	const url = apiBase(env.PI_STT_URL);
	return {
		url,
		apiKey: env.PI_STT_API_KEY || undefined,
		model: env.PI_STT_MODEL || (url ? "whisper-1" : undefined),
		fallback: env.PI_STT_FALLBACK_MODEL || undefined,
		language: env.PI_STT_LANGUAGE || undefined,
		prompt: env.PI_STT_PROMPT || undefined,
		thinking: env.PI_STT_THINKING || undefined,
	};
}

export const NO_STT =
	"No speech-to-text configured: set PI_STT_MODEL to a Gemini model in pi (provider/model-id), " +
	"or PI_STT_URL to an OpenAI-compatible transcription server";

/** The model name for the status line: the part after the provider. */
export const shortName = (model: string) => model.slice(model.indexOf("/") + 1);

async function errorDetail(response: Response): Promise<string> {
	const text = await response.text().catch(() => "");
	try {
		const body = JSON.parse(text);
		const detail = body.error?.message ?? body.detail ?? body.error;
		if (typeof detail === "string") return detail;
	} catch {}
	return text.slice(0, 200);
}

async function post(url: string, init: RequestInit, signal: AbortSignal): Promise<Response> {
	let response: Response;
	try {
		response = await fetch(url, { ...init, method: "POST", signal });
	} catch (error) {
		if (signal.aborted) throw error;
		const cause = (error as { cause?: { message?: string } }).cause?.message;
		throw new Error(`${new URL(url).host} unreachable: ${cause ?? (error as Error).message}`);
	}
	if (!response.ok) throw new Error(`HTTP ${response.status}: ${await errorDetail(response)}`);
	return response;
}

async function openaiTranscribe(config: SttConfig, model: string, audio: Buffer, signal: AbortSignal): Promise<string> {
	const form = new FormData();
	form.append("file", new Blob([new Uint8Array(audio)], { type: "audio/wav" }), "speech.wav");
	form.append("model", model);
	form.append("response_format", "json");
	if (config.language) form.append("language", config.language);
	if (config.prompt) form.append("prompt", config.prompt);
	const response = await post(
		`${config.url}/audio/transcriptions`,
		{ headers: config.apiKey ? { Authorization: `Bearer ${config.apiKey}` } : {}, body: form },
		signal,
	);
	const data = (await response.json()) as { text?: string };
	return (data.text ?? "").trim();
}

/** One native request, without fallback, so a comparison can count blocks and billed thinking. */
export async function geminiTranscribe(
	config: SttConfig,
	ref: string,
	audio: Buffer,
	signal: AbortSignal,
	registry: Registry,
): Promise<{ text: string; block?: string; thinkingTokens?: number }> {
	const slash = ref.indexOf("/");
	if (slash < 1) throw new Error(`${ref}: name a pi model as provider/model-id`);
	const model = registry.find(ref.slice(0, slash), ref.slice(slash + 1));
	if (!model) throw new Error(`pi has no model ${ref}`);
	if (model.api !== "google-generative-ai")
		throw new Error(`${ref} uses ${model.api}; transcription needs a google-generative-ai model, or PI_STT_URL`);
	const auth = await registry.getApiKeyAndHeaders(model);
	if (!auth.ok) throw new Error(auth.error);
	// A null header value means "do not send".
	const headers: Record<string, string> = { "Content-Type": "application/json" };
	for (const [name, value] of Object.entries(auth.headers ?? {})) if (value !== null) headers[name] = value;
	// pi sets Authorization for providers with authHeader (gateways); Google itself takes the key header.
	if (auth.apiKey && !Object.keys(headers).some((h) => h.toLowerCase() === "authorization"))
		headers["x-goog-api-key"] = auth.apiKey;
	const base = (auth.baseUrl || model.baseUrl || GOOGLE_BASE).replace(/\/+$/, "");
	const response = await post(
		`${base}/models/${model.id}:generateContent`,
		{
			headers,
			body: JSON.stringify({
				...(config.thinking ? { generationConfig: { thinkingConfig: { thinkingLevel: config.thinking } } } : {}),
				contents: [
					{
						role: "user",
						parts: [
							{ text: config.prompt ?? GEMINI_PROMPT },
							{ inlineData: { mimeType: "audio/wav", data: audio.toString("base64") } },
						],
					},
				],
			}),
		},
		signal,
	);
	const data = await response.json();
	const candidate = data.candidates?.[0];
	// Gemini reports input blocks on the prompt and output blocks on the candidate.
	const thinkingTokens = data.usageMetadata?.thoughtsTokenCount;
	const block = data.promptFeedback?.blockReason;
	if (block) return { text: "", block, thinkingTokens };
	const reason = candidate?.finishReason;
	if (reason && reason !== "STOP") {
		if (["SAFETY", "PROHIBITED_CONTENT", "BLOCKLIST", "SPII", "RECITATION"].includes(reason)) {
			return { text: "", block: reason, thinkingTokens };
		}
		// Truncation and other abnormal finishes are failures, not policy blocks or silence.
		throw new Error(`incomplete transcription (${reason})`);
	}
	const parts: { text?: string; thought?: boolean }[] = candidate?.content?.parts ?? [];
	const text = parts
		.filter((p) => typeof p.text === "string" && !p.thought)
		.map((p) => p.text)
		.join("")
		.trim();
	return { text, thinkingTokens };
}

async function transcribeWith(config: SttConfig, model: string, audio: Buffer, signal: AbortSignal, registry: Registry) {
	if (config.url) return openaiTranscribe(config, model, audio, signal);
	const result = await geminiTranscribe(config, model, audio, signal, registry);
	if (result.block) throw new Error(`blocked (${result.block})`);
	return result.text;
}

/** The model, then the fallback once on an error. An empty transcript is not an error. */
export async function transcribe(
	config: SttConfig,
	audio: Buffer,
	signal: AbortSignal,
	registry: Registry,
): Promise<{ text: string; model: string; note?: string }> {
	const { model, fallback } = config;
	if (!model) throw new Error(NO_STT);
	try {
		return { text: await transcribeWith(config, model, audio, signal, registry), model };
	} catch (error) {
		if (!fallback || fallback === model || signal.aborted) throw error;
		const note = `${shortName(model)} failed: ${(error as Error).message}`;
		try {
			return { text: await transcribeWith(config, fallback, audio, signal, registry), model: fallback, note };
		} catch (second) {
			throw new Error(`${note}; ${shortName(fallback)} failed: ${(second as Error).message}`);
		}
	}
}
