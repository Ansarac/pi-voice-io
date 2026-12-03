/**
 * Speech output for pi: text to speech on an OpenAI-compatible TTS server (PI_TTS_URL), played
 * with ffplay as it streams.
 *
 *   /speak                turn speech for this session on, or off again
 *   /speak on | off       speech for this session: the speak tool is active, and the agent
 *                         speaks the gist of each reply, only while on
 *   /speak <text>         speak a line yourself (/speak --voice NAME --instructions STYLE Hello)
 *   /speak voices         list the server's voices
 *   /speak stop           stop playback and drop the queue
 *
 * The server streams raw PCM for response_format "pcm" (OpenAI's convention: 24 kHz, 16-bit,
 * mono); ffplay plays it from stdin, so sound starts with the first chunk. Lines play one after
 * another.
 *
 * On/off is stored in the session (a custom entry), so it survives /reload and resume and
 * follows the branch on /tree; a new session starts off.
 *
 * Turning speech on or off also puts a note in the conversation, delivered with the next
 * prompt: the tool's guideline alone reaches the model only inside a re-sent block of tools
 * and rules, where two changed lines among dozens went unnoticed mid-session.
 *
 * Voice relay (relay/relay.ts): with PI_VOICE_TOKEN set, lines go to the relay, which plays
 * them on its computer, one session after another. In an SSH session the relay is the only way
 * to be heard: without a token nothing is registered there. Locally the relay is used while it
 * runs, and lines play here directly when it does not.
 */

import type { ChildProcess } from "node:child_process";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { playerExit, startPlayer } from "../src/audio.ts";
import { playRelay, RelayDown, REMOTE, relayGet, TOKEN } from "../src/relay-client.ts";
import { fetchSpeech, fetchVoices, type Line, MAX_CHARS, NO_TTS_URL, ttsConfig, type Voices } from "../src/tts.ts";

const tts = ttsConfig();

/** The voices of the server that will speak: the relay's where it plays the lines. */
async function voices(): Promise<Voices> {
	if (TOKEN) {
		try {
			return JSON.parse(await relayGet("/voices")) as Voices;
		} catch (error) {
			if (REMOTE || !tts.url) throw error;
		}
	}
	return fetchVoices(tts);
}

const MODE_ENTRY = "speak-mode";
const NOTE_TYPE = "speak-note";

// Measured with fresh pi sessions: "you may speak whenever you choose" spoke in 0 of 5 replies;
// this one at the hand-back of every reply that called for it, never mid-task in tasks of
// under a minute, and not when the user asked for silence.
const GUIDELINE =
	"Speech is on: the user is listening. In each reply, use speak when you hand back to the user, to say its gist in a few sentences, " +
	"as you would to someone next to you: the result, the question or decision you need from them, a problem you hit, or the core of an explanation. " +
	"During long work, you may also speak a short progress note at a milestone (a phase done, a change of plan, a long wait ahead), " +
	"but not for routine steps. Speech is heard once, not read, so leave code, paths, lists and details to the text.";
const OFF_NOTE = "Speech is off: the speak tool is gone; reply in text only.";

const USAGE =
	"Usage: /speak (on or off)  |  /speak on|off  |  /speak [--voice NAME] [--instructions STYLE] <text>  |  /speak voices  |  /speak stop";

export default function speak(pi: ExtensionAPI): void {
	if (REMOTE && !TOKEN) return;

	let queue: Promise<void> = Promise.resolve();
	let generation = 0;
	const live = new Set<{ abort: AbortController; player?: ChildProcess }>();
	let pending = 0;
	let on = false;

	function status(ctx: ExtensionContext | undefined): void {
		const label = pending > 0 ? `🔊 speaking${pending > 1 ? ` (${pending})` : ""}` : on ? "🔈 speech on" : undefined;
		ctx?.ui.setStatus("speak", label);
	}

	/** Activates or deactivates the speak tool to match `on`. */
	function apply(ctx: ExtensionContext): void {
		const active = pi.getActiveTools().filter((name) => name !== "speak");
		pi.setActiveTools(on ? [...active, "speak"] : active);
		status(ctx);
	}

	/** On/off from the last speak-mode entry on the current branch. */
	function restore(ctx: ExtensionContext): void {
		on = false;
		for (const entry of ctx.sessionManager.getBranch())
			if (entry.type === "custom" && entry.customType === MODE_ENTRY) on = Boolean((entry.data as { on?: boolean })?.on);
		apply(ctx);
	}

	function stop(): void {
		generation++;
		for (const item of live) {
			item.abort.abort();
			item.player?.kill();
		}
		live.clear();
	}

	/** Plays a line here: fetches the audio and pipes it into ffplay. */
	async function playHere(
		line: Line,
		item: { abort: AbortController; player?: ChildProcess },
		onStarted: () => void,
	): Promise<void> {
		const pcm = await fetchSpeech(tts, line, item.abort.signal);
		const player = startPlayer();
		item.player = player;
		const exited = playerExit(player, () => item.abort.signal.aborted);
		let first = true;
		pcm.on("data", (chunk: Buffer) => {
			if (first) {
				first = false;
				onStarted();
			}
			player.stdin?.write(chunk);
		});
		pcm.on("end", () => player.stdin?.end());
		pcm.on("error", () => player.stdin?.end());
		await exited;
	}

	/**
	 * Queues a line. `started` settles once its audio begins (or fails), `done` when it
	 * finished playing; a line stopped before its turn resolves both without sound.
	 */
	function enqueue(line: Line, ctx?: ExtensionContext): { started: Promise<void>; done: Promise<void> } {
		const gen = generation;
		let markStarted!: () => void;
		let failStarted!: (e: Error) => void;
		const started = new Promise<void>((res, rej) => {
			markStarted = res;
			failStarted = rej;
		});
		pending++;
		status(ctx);
		const done = (queue = queue.then(async () => {
			if (gen !== generation) return markStarted();
			const item: { abort: AbortController; player?: ChildProcess } = { abort: new AbortController() };
			live.add(item);
			try {
				if (TOKEN) {
					try {
						await playRelay(line, item.abort.signal, markStarted);
						return markStarted();
					} catch (error) {
						if (REMOTE || !(error instanceof RelayDown)) throw error;
					}
				}
				await playHere(line, item, markStarted);
				markStarted();
			} catch (error) {
				if (item.abort.signal.aborted) markStarted();
				else {
					failStarted(error as Error);
					throw error;
				}
			} finally {
				live.delete(item);
				pending--;
				status(ctx);
			}
		}));
		// The queue goes on after a failed line; the failure reaches the caller via `started`.
		queue = queue.catch(() => undefined);
		done.catch(() => undefined);
		return { started, done: done.catch(() => undefined) };
	}

	pi.registerTool({
		name: "speak",
		label: "Speak",
		description:
			"Say a short text aloud on the user's speakers (text to speech). " +
			"Returns when the audio starts; playback continues while you work.",
		promptSnippet: "Say a short text aloud to the user (TTS)",
		promptGuidelines: [GUIDELINE],
		defaultActive: false,
		parameters: Type.Object({
			text: Type.String({ description: "What to say, as spoken sentences", maxLength: MAX_CHARS }),
			voice: Type.Optional(
				Type.String({ description: "Omit for the user's default voice; set only to a voice the user named" }),
			),
			instructions: Type.Optional(
				Type.String({ description: "Speaking style, e.g. 'calm, slightly faster', if the server supports it" }),
			),
		}),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const { started } = enqueue(params, ctx);
			await started;
			return {
				content: [{ type: "text", text: "Speaking." }],
				details: { chars: params.text.length, voice: params.voice ?? tts.voice ?? "server default" },
			};
		},
	});

	pi.registerCommand("speak", {
		description:
			"Speech: /speak turns it on or off (lets the agent speak), or /speak on|off; /speak [--voice NAME] [--instructions STYLE] <text>; /speak voices; /speak stop",
		handler: async (args, ctx) => {
			const given = (args ?? "").trim();
			// Bare /speak toggles.
			const input = given || (on ? "off" : "on");
			if (input === "on" && REMOTE) {
				try {
					await relayGet("/health");
				} catch (error) {
					return ctx.ui.notify(`Speech needs the voice relay: ${(error as Error).message}`, "error");
				}
			} else if (input === "on" && !tts.url) return ctx.ui.notify(NO_TTS_URL, "error");
			if (input === "on" || input === "off") {
				const changed = on !== (input === "on");
				on = input === "on";
				pi.appendEntry(MODE_ENTRY, { on });
				if (changed)
					pi.sendMessage(
						{ customType: NOTE_TYPE, content: on ? GUIDELINE : OFF_NOTE, display: false },
						{ deliverAs: "nextTurn" },
					);
				if (!on) stop();
				apply(ctx);
				return ctx.ui.notify(
					on ? "Speech on: the agent speaks the gist of each reply. /speak again turns it off." : "Speech off.",
					"info",
				);
			}
			if (input === "stop") {
				stop();
				return ctx.ui.notify("Speech stopped.", "info");
			}
			if (input === "voices") {
				try {
					const { default_voice, voices: list } = await voices();
					const mine = tts.voice ?? default_voice;
					const width = Math.max(...list.map((v) => v.id.length));
					const lines = list.map(
						(v) =>
							`${v.id === mine ? "*" : " "} ${v.id.padEnd(width)}  ${[v.native_language, v.description].filter(Boolean).join(": ")}`,
					);
					return ctx.ui.notify(`Voices (* = default${tts.voice ? ", PI_TTS_VOICE" : ""}):\n${lines.join("\n")}`, "info");
				} catch (error) {
					return ctx.ui.notify(`Listing voices failed: ${(error as Error).message}`, "error");
				}
			}
			const line: Line = { text: input };
			line.text = line.text
				.replace(/--(voice|instructions)\s+("([^"]*)"|\S+)\s*/g, (_m, key: string, raw: string, quoted?: string) => {
					line[key as "voice" | "instructions"] = quoted ?? raw;
					return "";
				})
				.trim();
			if (!line.text) return ctx.ui.notify(`Speech is ${on ? "on" : "off"}. ${USAGE}`, "info");
			const t0 = Date.now();
			try {
				await enqueue(line, ctx).started;
				ctx.ui.notify(`Audio started after ${((Date.now() - t0) / 1000).toFixed(1)} s`, "info");
			} catch (error) {
				ctx.ui.notify(`Speak failed: ${(error as Error).message}`, "error");
			}
		},
	});

	pi.on("session_start", async (_event, ctx) => restore(ctx));
	pi.on("session_tree", async (_event, ctx) => restore(ctx));

	pi.on("session_shutdown", async () => {
		stop();
	});
}
