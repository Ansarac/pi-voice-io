/**
 * Voice clips for a native Gemini conversation model: pi-ai has no audio content, so dictate
 * sends a placeholder ("[voice message <id>, <n> s]") and attaches the clip to the request.
 */

/** pi-ai APIs that serialize to Gemini's native contents/parts, which accept inlineData audio. */
export const AUDIO_APIS = new Set(["google-generative-ai", "google-vertex"]);
export const hearsAudio = (model: { api?: string } | undefined) => AUDIO_APIS.has(model?.api ?? "");
export const VOICE_TAG = /\[voice message ([0-9a-f]{8}), \d+ s\]/g;

type GeminiPart = { text?: string; inlineData?: unknown };

/** Attaches each placeholder's clip to the parts holding it; returns the number attached. */
export function attachClips(
	contents: { role?: string; parts?: GeminiPart[] }[],
	clips: Map<string, string>,
): number {
	let attached = 0;
	for (const content of contents) {
		if (content.role !== "user" || !Array.isArray(content.parts) || content.parts.some((p) => p.inlineData))
			continue;
		const ids = content.parts.flatMap((p) =>
			typeof p.text === "string" ? [...p.text.matchAll(VOICE_TAG)].map((m) => m[1]) : [],
		);
		for (const id of ids) {
			const data = clips.get(id);
			if (!data) continue;
			content.parts.push({ inlineData: { mimeType: "audio/wav", data } });
			attached++;
		}
	}
	return attached;
}
