import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import { decodeFile, wav } from "../src/audio.ts";
import { geminiTranscribe, type Registry } from "../src/stt.ts";

/** Interleave the models. Abort on request errors rather than counting them as blocks or misses. */
export async function compareClip(
	registry: Registry,
	models: [string, string],
	audio: Buffer,
	expected: string,
	rounds: number,
) {
	const results = models.map((model) => ({
		model,
		blocks: 0,
		exact: 0,
		latencyMs: [] as number[],
		thinkingTokens: [] as (number | null)[],
	}));
	for (let i = 0; i < rounds; i++) {
		for (const row of results) {
			const start = performance.now();
			const result = await geminiTranscribe(
				{ thinking: "low", prompt: process.env.PI_STT_PROMPT || undefined },
				row.model,
				audio,
				AbortSignal.timeout(60_000),
				registry,
			);
			row.latencyMs.push(Math.round(performance.now() - start));
			row.thinkingTokens.push(result.thinkingTokens ?? null);
			if (result.block) row.blocks++;
			else if (result.text === expected) row.exact++;
		}
	}
	return results;
}

async function main() {
	const [flag, a, b, ...paths] = process.argv.slice(2);
	if (flag !== "--send" || !paths.length || a === b) {
		throw new Error("Usage: node scripts/compare-stt.ts --send provider/modelA provider/modelB clip.wav [...]\n" +
			"Sends each clip 10 times to EACH model. Put its reference transcript in clip.wav.txt.");
	}
	// Check every reference before spending any requests on the first clip.
	const clips = await Promise.all(paths.map(async (path) => {
		const expected = (await readFile(`${path}.txt`, "utf8")).trim();
		if (!expected) throw new Error(`Empty reference: ${path}.txt`);
		return { path, expected };
	}));
	const { ModelRegistry, ModelRuntime } = await import("@earendil-works/pi-coding-agent");
	const runtime = await ModelRuntime.create({ allowModelNetwork: false });
	try {
		const registry = new ModelRegistry(runtime);
		for (const ref of [a, b]) {
			const slash = ref.indexOf("/");
			if (slash < 1 || registry.find(ref.slice(0, slash), ref.slice(slash + 1))?.api !== "google-generative-ai") {
				throw new Error(`Not a configured native Gemini model: ${ref}`);
			}
		}
		for (const { path, expected } of clips) {
			const audio = wav(await decodeFile(path));
			const results = await compareClip(registry, [a, b], audio, expected, 10);
			console.log(JSON.stringify({ clip: basename(path), results }));
		}
	} finally {
		await runtime.settleCredentialWrites();
	}
}

if (import.meta.main) {
	main().catch((error) => {
		console.error(error.message);
		process.exitCode = 1;
	});
}
