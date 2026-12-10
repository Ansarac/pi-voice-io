/**
 * Voice dictation for pi: record with ffmpeg, transcribe with a Gemini model configured in pi
 * or an OpenAI-compatible transcription server (see src/stt.ts).
 *
 *   alt+m (or /dictate)   start recording
 *   alt+m (recording)     stop; the transcript goes into the editor, Enter sends it
 *   enter (recording)     stop and send: a native Gemini conversation model gets the audio
 *                         itself, any other model the transcript
 *   enter (transcribing)  send editor text + transcript as soon as it arrives
 *   esc                   cancel
 *   /dictate <file>       transcribe an audio or video file into the editor (pieces of 5 min)
 *
 * Audio to the conversation model: pi-ai has no audio content, so a placeholder user message is
 * sent and before_provider_request attaches the clip as inlineData. Clips live in memory only;
 * after a restart, or with a non-Gemini model, the placeholder says so.
 *
 * Microphone: in an SSH session the microphone of pi's machine is not the user's, so it records
 * through the voice relay (relay/relay.ts, POST /record); without PI_VOICE_TOKEN nothing is
 * registered there. Locally it records through the relay while one runs (the relay then holds
 * speech while recording and chimes), directly with ffmpeg otherwise. Either way the audio is
 * raw 16 kHz PCM and the WAV is built in memory: the voice never touches the disk.
 */

import { randomUUID } from "node:crypto";
import { readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type AutocompleteItem, isKeyRelease, type KeyId, matchesKey } from "@earendil-works/pi-tui";
import {
	type Capture,
	decodeFile,
	RECORD_RATE,
	rmsLevel,
	type Sink,
	splitPcm,
	startCapture,
	wav,
} from "../src/audio.ts";
import { RelayDown, REMOTE, recordRelay, TOKEN } from "../src/relay-client.ts";
import { attachClips, audioProviders, hearsAudio, VOICE_TAG } from "../src/clips.ts";
import { NO_STT, shortName, sttConfig, transcribe } from "../src/stt.ts";

// ── Recording ───────────────────────────────────────────────────────────────

interface Recording {
	created: number;
	/** Set once the microphone delivers audio. */
	device?: string;
	started?: number;
	level?: number;
	/** Stops and resolves with the WAV; rejects if the recording failed. */
	stop(): Promise<Buffer>;
	kill(): void;
}

/** Through the relay where there is a token, else (or locally with the relay down) directly. */
function startRecording(onDied: (error: Error) => void): Recording {
	const chunks: Buffer[] = [];
	let bytes = 0;
	let ending = false;
	let finish: (error?: Error) => void = () => undefined;
	const done = new Promise<void>((resolve, reject) => {
		finish = (error) => (error ? reject(error) : resolve());
	});
	done.catch((error: Error) => {
		if (!ending) onDied(error);
	});
	const sink: Sink = {
		live(device) {
			recording.device = device;
			recording.started = Date.now();
		},
		data(pcm) {
			recording.level = rmsLevel(pcm, bytes % 2);
			chunks.push(pcm);
			bytes += pcm.length;
		},
		end(error) {
			if (error instanceof RelayDown && !REMOTE && !ending) {
				source = startCapture(sink);
				return;
			}
			finish(error);
		},
	};
	let source: Capture = TOKEN ? recordRelay(sink) : startCapture(sink);
	const recording: Recording = {
		created: Date.now(),
		async stop() {
			ending = true;
			source.stop();
			await done;
			return wav(Buffer.concat(chunks));
		},
		kill() {
			ending = true;
			source.kill();
			chunks.length = 0;
		},
	};
	return recording;
}

// ── Files ───────────────────────────────────────────────────────────────────

const MEDIA = /\.(wav|mp3|m4a|aac|ogg|oga|opus|flac|wma|amr|webm|weba|mp4|mkv|mov|avi|3gp)$/i;

/** The argument as a path: surrounding quotes dropped (a path dropped into the terminal), `~` expanded. */
export function filePath(arg: string, cwd: string): string {
	let path = arg.trim().replace(/^(["'])(.*)\1$/, "$2");
	if (path === "~" || /^~[/\\]/.test(path)) path = homedir() + path.slice(1);
	return resolve(cwd, path);
}

/** Directories and audio or video files under what has been typed. */
async function mediaCompletions(prefix: string): Promise<AutocompleteItem[] | null> {
	const dir = prefix.slice(0, Math.max(prefix.lastIndexOf("/"), prefix.lastIndexOf("\\")) + 1);
	const base = prefix.slice(dir.length).toLowerCase();
	try {
		const entries = await readdir(filePath(dir || ".", process.cwd()), { withFileTypes: true });
		const items = entries
			.filter((e) => e.name.toLowerCase().startsWith(base) && (base.startsWith(".") || !e.name.startsWith(".")))
			.filter((e) => e.isDirectory() || MEDIA.test(e.name))
			.slice(0, 100)
			.map((e) => {
				const name = e.isDirectory() ? `${e.name}/` : e.name;
				return { value: dir + name, label: name };
			});
		return items.length > 0 ? items : null;
	} catch {
		return null;
	}
}

// ── Extension ───────────────────────────────────────────────────────────────

// alt+m: free in pi and in common terminals, one hand.
const SHORTCUT = (process.env.PI_DICTATE_SHORTCUT || "alt+m") as KeyId;
const WIDGET = "dictate";
const MAX_MS = 5 * 60_000;
/** Below ~0.3 s of 16 kHz mono 16-bit audio there is nothing to transcribe. */
const MIN_BYTES = 44 + RECORD_RATE * 2 * 0.3;

type State =
	| { kind: "recording"; recording: Recording; timer: ReturnType<typeof setInterval> }
	| { kind: "transcribing"; abort: AbortController; send: boolean; direct: boolean; file?: string };

export default function dictate(pi: ExtensionAPI): void {
	const stt = sttConfig();
	// In an SSH session the microphone is the relay's, and needs its token; files still work.
	const mic = !REMOTE || Boolean(TOKEN);
	if (!mic && !stt.model) return;
	const allowedAudio = audioProviders();
	const canHear = (model: ExtensionContext["model"]) => hearsAudio(model, allowedAudio);
	let state: State | undefined;
	/** Placeholder id -> base64 wav, for this process only: the voice is never written to disk. */
	const clips = new Map<string, string>();

	function sendText(ctx: ExtensionContext, message: string): void {
		// Like Enter: a new turn when idle, a steer while the agent works.
		if (ctx.isIdle()) pi.sendUserMessage(message);
		else pi.sendUserMessage(message, { deliverAs: "steer" });
	}

	function render(ctx: ExtensionContext): void {
		if (!state) return ctx.ui.setWidget(WIDGET, undefined);
		if (state.kind === "recording") {
			const { recording } = state;
			if (recording.started === undefined)
				return ctx.ui.setWidget(WIDGET, ["○ opening the microphone…   esc cancel"]);
			const secs = Math.floor((Date.now() - recording.started) / 1000);
			const db = recording.level;
			const n = db === undefined ? 0 : Math.max(0, Math.min(10, Math.round(((db + 60) / 60) * 10)));
			const bar = `${"█".repeat(n)}${"░".repeat(10 - n)}`;
			ctx.ui.setWidget(WIDGET, [
				`● recording ${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, "0")} · ${recording.device} · ${bar}` +
					`   ${SHORTCUT} / enter stop · esc cancel`,
			]);
		} else if (state.direct) {
			ctx.ui.setWidget(WIDGET, ["… sending audio"]);
		} else {
			ctx.ui.setWidget(WIDGET, [
				`… transcribing ${state.file ? `${state.file} ` : ""}(${shortName(stt.model ?? "?")})` +
					`${state.send ? ", then send" : ""}` +
					`   ${state.send ? "" : "enter send · "}esc cancel`,
			]);
		}
	}

	function start(ctx: ExtensionContext): void {
		if (!mic)
			return ctx.ui.notify(
				"No microphone in this SSH session: set PI_VOICE_TOKEN to record through the relay. " +
					"/dictate <file> transcribes a file.",
				"error",
			);
		if (!stt.model && !canHear(ctx.model)) return ctx.ui.notify(NO_STT, "error");
		const recording = startRecording((error) => {
			if (state?.kind !== "recording" || state.recording !== recording) return;
			clearInterval(state.timer);
			state = undefined;
			render(ctx);
			ctx.ui.notify(`Recording failed: ${error.message}`, "error");
		});
		const timer = setInterval(() => {
			if (Date.now() - recording.created > MAX_MS) void finish(ctx, false);
			else render(ctx);
		}, 200);
		state = { kind: "recording", recording, timer };
		render(ctx);
	}

	async function finish(ctx: ExtensionContext, send: boolean): Promise<void> {
		if (state?.kind !== "recording") return;
		const { recording, timer } = state;
		clearInterval(timer);
		const abort = new AbortController();
		const mine: State = { kind: "transcribing", abort, send, direct: send && canHear(ctx.model) };
		state = mine;
		render(ctx);
		try {
			const audio = await recording.stop();
			if (abort.signal.aborted) return;
			if (audio.length < MIN_BYTES) {
				ctx.ui.notify("Recording too short, nothing transcribed.", "warning");
				return;
			}
			if (mine.direct) {
				const id = randomUUID().slice(0, 8);
				clips.set(id, audio.toString("base64"));
				const secs = Math.max(1, Math.round((audio.length - 44) / (RECORD_RATE * 2)));
				const typed = ctx.ui.getEditorText().trimEnd();
				const tag = `[voice message ${id}, ${secs} s]`;
				ctx.ui.setEditorText("");
				sendText(ctx, typed ? `${typed} ${tag}` : tag);
				return;
			}
			const result = await transcribe(stt, audio, abort.signal, ctx.modelRegistry);
			if (abort.signal.aborted) return;
			if (result.note) ctx.ui.notify(`${result.note}; used ${shortName(result.model)}`, "warning");
			if (!result.text) {
				ctx.ui.notify("No speech found.", "warning");
				return;
			}
			deliver(ctx, result.text, mine.send);
		} catch (error) {
			if (!abort.signal.aborted) ctx.ui.notify(`Dictation failed: ${(error as Error).message}`, "error");
		} finally {
			if (state === mine) {
				state = undefined;
				render(ctx);
			}
		}
	}

	/** Into the editor after what is typed there, or sent with it. */
	function deliver(ctx: ExtensionContext, text: string, send: boolean): void {
		const typed = ctx.ui.getEditorText();
		if (send) {
			ctx.ui.setEditorText("");
			sendText(ctx, typed.trim() ? `${typed.trimEnd()} ${text}` : text);
		} else {
			ctx.ui.pasteToEditor(typed && !/\s$/.test(typed) ? ` ${text}` : text);
		}
	}

	/** Transcribes a file in pieces no longer than a recording; a failure keeps the pieces before it. */
	async function transcribeFile(ctx: ExtensionContext, arg: string): Promise<void> {
		if (state) return ctx.ui.notify("Dictation is busy; esc cancels it.", "warning");
		if (!stt.model) return ctx.ui.notify(NO_STT, "error");
		const path = filePath(arg, ctx.cwd);
		const name = basename(path);
		const abort = new AbortController();
		const mine: State = { kind: "transcribing", abort, send: false, direct: false, file: name };
		state = mine;
		render(ctx);
		const texts: string[] = [];
		let failed = false;
		try {
			const info = await stat(path).catch(() => undefined);
			if (!info?.isFile()) throw new Error(info ? `${path} is not a file` : `${path} not found`);
			const pcm = await decodeFile(path, abort.signal);
			if (abort.signal.aborted) return;
			if (pcm.length < MIN_BYTES - 44) return ctx.ui.notify(`${name}: no audio to transcribe.`, "warning");
			const pieces = splitPcm(pcm, MAX_MS / 1000);
			for (const [i, piece] of pieces.entries()) {
				if (pieces.length > 1) {
					mine.file = `${name} ${i + 1}/${pieces.length}`;
					render(ctx);
				}
				const result = await transcribe(stt, wav(piece), abort.signal, ctx.modelRegistry);
				if (abort.signal.aborted) return;
				if (result.note) ctx.ui.notify(`${result.note}; used ${shortName(result.model)}`, "warning");
				if (result.text) texts.push(result.text);
			}
		} catch (error) {
			if (abort.signal.aborted) return;
			failed = true;
			const kept = texts.length > 0 ? "; the transcript before it is in the editor" : "";
			ctx.ui.notify(`Transcribing ${mine.file} failed: ${(error as Error).message}${kept}`, "error");
		} finally {
			if (state === mine) {
				state = undefined;
				render(ctx);
			}
		}
		if (texts.length > 0) deliver(ctx, texts.join("\n\n"), mine.send && !failed);
		else if (!failed) ctx.ui.notify(`${name}: no speech found.`, "warning");
	}

	function cancel(ctx: ExtensionContext): void {
		if (!state) return;
		if (state.kind === "recording") {
			clearInterval(state.timer);
			state.recording.kill();
		} else {
			state.abort.abort();
		}
		state = undefined;
		render(ctx);
		ctx.ui.notify("Dictation cancelled.", "info");
	}

	function toggle(ctx: ExtensionContext): void {
		if (!ctx.hasUI) return;
		if (!state) start(ctx);
		else if (state.kind === "recording") void finish(ctx, false);
	}

	let unlisten: (() => void) | undefined;
	pi.on("session_start", (_event, ctx) => {
		unlisten?.();
		unlisten = ctx.hasUI
			? ctx.ui.onTerminalInput((data) => {
					if (isKeyRelease(data)) return undefined;
					if (matchesKey(data, SHORTCUT)) {
						toggle(ctx);
						return { consume: true };
					}
					if (!state) return undefined;
					if (matchesKey(data, "escape")) {
						cancel(ctx);
						return { consume: true };
					}
					if (matchesKey(data, "enter")) {
						if (state.kind === "recording") void finish(ctx, true);
						else {
							// A second Enter before the transcript arrives: send it when it does.
							state.send = true;
							render(ctx);
						}
						return { consume: true };
					}
					return undefined;
				})
			: undefined;
	});

	// Fallback when the terminal listener does not see the key.
	pi.registerShortcut(SHORTCUT, {
		description: "Dictate: start, or stop and put the transcript into the editor",
		handler: async (ctx) => toggle(ctx),
	});
	pi.registerCommand("dictate", {
		description:
			`Start voice dictation (${SHORTCUT}); ${SHORTCUT} stops into the editor, enter stops and sends, esc cancels. ` +
			"With a file: transcribe it into the editor",
		getArgumentCompletions: mediaCompletions,
		handler: async (args, ctx) => {
			if (!ctx.hasUI) return;
			// Not awaited: the command returns, and enter and esc act on the transcription.
			if (args.trim()) void transcribeFile(ctx, args);
			else toggle(ctx);
		},
	});

	// The audio itself, for a native Gemini request. Other providers never see the clips.
	pi.on("before_provider_request", (event, ctx) => {
		if (clips.size === 0 || !canHear(ctx.model)) return undefined;
		const contents = (event.payload as { contents?: unknown })?.contents;
		if (!Array.isArray(contents)) return undefined;
		return attachClips(contents, clips) > 0 ? event.payload : undefined;
	});

	// A placeholder whose audio cannot be attached would read as an empty message.
	pi.on("context", (event, ctx) => {
		const hears = canHear(ctx.model);
		const mark = (text: string) =>
			text.replace(VOICE_TAG, (tag, id: string) =>
				hears && clips.has(id) ? tag : `${tag.slice(0, -1)}, audio no longer available]`,
			);
		let changed = false;
		const messages = event.messages.map((message) => {
			if (message.role !== "user") return message;
			const { content } = message;
			if (typeof content === "string") {
				const text = mark(content);
				if (text === content) return message;
				changed = true;
				return { ...message, content: text };
			}
			const parts = content.map((part) => {
				if (part.type !== "text") return part;
				const text = mark(part.text);
				if (text === part.text) return part;
				changed = true;
				return { ...part, text };
			});
			return parts.some((p, i) => p !== content[i]) ? { ...message, content: parts } : message;
		});
		return changed ? { messages } : undefined;
	});

	pi.on("session_shutdown", async () => {
		clips.clear();
		unlisten?.();
		unlisten = undefined;
		if (state?.kind === "recording") {
			clearInterval(state.timer);
			state.recording.kill();
		} else if (state?.kind === "transcribing") state.abort.abort();
		state = undefined;
	});
}
