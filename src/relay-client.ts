/**
 * Client of the voice relay (relay/relay.ts): speech and recording on the computer you sit at,
 * for pi sessions on other machines. Shared by dictate and speak.
 */

import { Agent, request } from "node:http";
import type { Line } from "./tts.ts";
import type { Capture, Sink } from "./audio.ts";

/** pi runs in an SSH session: this machine's microphone and speakers are not the user's. */
export const REMOTE = Boolean(process.env.SSH_CONNECTION);
export const TOKEN = process.env.PI_VOICE_TOKEN || undefined;
export const DEFAULT_PORT = 8766;
/** PI_VOICE_RELAY_URL, else the SSH client's address (the first field of SSH_CONNECTION), else this machine. */
export const RELAY = (
	process.env.PI_VOICE_RELAY_URL ??
	`http://${process.env.SSH_CONNECTION?.split(" ")[0] ?? "127.0.0.1"}:${DEFAULT_PORT}`
).replace(/\/+$/, "");

/**
 * Own agent without keep-alive: a socket the relay closed while idle would fail the next
 * request, and the global agent may send LAN traffic to an HTTP proxy (NODE_USE_ENV_PROXY).
 */
const agent = new Agent({ keepAlive: false });
const CONNECT_TIMEOUT_MS = 2000;

/** The relay could not be reached at all: locally, play or record directly instead. */
export class RelayDown extends Error {}

type Request = ReturnType<typeof request>;

/** Fails the request when connecting takes longer than CONNECT_TIMEOUT_MS; returns whether it connected. */
function watchConnect(req: Request): () => boolean {
	let connected = false;
	req.on("socket", (socket) => {
		if (!socket.connecting) return void (connected = true);
		const timer = setTimeout(() => req.destroy(new Error("connect timed out")), CONNECT_TIMEOUT_MS);
		socket.once("connect", () => {
			connected = true;
			clearTimeout(timer);
		});
		socket.once("close", () => clearTimeout(timer));
	});
	return () => connected;
}

function errorOf(text: string): string {
	try {
		return JSON.parse(text).error ?? text.slice(0, 300);
	} catch {
		return text.slice(0, 300);
	}
}

/** GET with a short timeout; rejects unless the relay answers 200. */
export function relayGet(path: string): Promise<string> {
	return new Promise((resolve, reject) => {
		const req = request(
			`${RELAY}${path}`,
			{ agent, timeout: 5000, headers: { Authorization: `Bearer ${TOKEN}` } },
			(res) => {
				let text = "";
				res.setEncoding("utf8");
				res.on("data", (d) => (text += d));
				res.on("end", () =>
					res.statusCode === 200
						? resolve(text)
						: reject(new Error(`voice relay HTTP ${res.statusCode}: ${errorOf(text)}`)),
				);
			},
		);
		req.on("timeout", () => req.destroy(new Error("timed out")));
		req.on("error", (e) => reject(new Error(`voice relay ${RELAY} unreachable: ${e.message}`)));
		req.end();
	});
}

/**
 * Plays a line on the relay's computer: resolves when it finished playing there, calls
 * `onStarted` when its audio began. Aborting `signal` stops it.
 */
export function playRelay(line: Line, signal: AbortSignal, onStarted: () => void): Promise<void> {
	return new Promise((resolve, reject) => {
		let settled = false;
		const settle = (error?: Error) => {
			if (settled) return;
			settled = true;
			error && !signal.aborted ? reject(error) : resolve();
		};
		const req = request(
			`${RELAY}/speak`,
			{
				method: "POST",
				agent,
				signal,
				headers: { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` },
			},
			(res) => {
				let text = "";
				res.setEncoding("utf8");
				if (res.statusCode !== 200) {
					res.on("data", (d) => (text += d));
					res.on("end", () => settle(new Error(`voice relay HTTP ${res.statusCode}: ${errorOf(text)}`)));
					return;
				}
				res.on("data", (d) => {
					if (!text) onStarted();
					text += d;
				});
				res.on("end", () => {
					const failed = /^error (.*)$/m.exec(text);
					settle(failed ? new Error(failed[1]) : undefined);
				});
				res.on("close", () => settle(new Error(`voice relay ${RELAY}: connection lost`)));
			},
		);
		const connected = watchConnect(req);
		req.on("error", (e) =>
			settle(connected() ? e : new RelayDown(`voice relay ${RELAY} unreachable: ${e.message}`)),
		);
		req.end(JSON.stringify(line));
	});
}

/** Records the relay computer's microphone (POST /record): the open request body keeps it on. */
export function recordRelay(sink: Sink): Capture {
	const req = request(
		`${RELAY}/record`,
		{ method: "POST", agent, headers: { Authorization: `Bearer ${TOKEN}`, "Transfer-Encoding": "chunked" } },
		(res) => {
			if (res.statusCode !== 200) {
				let text = "";
				res.setEncoding("utf8");
				res.on("data", (d) => (text += d));
				res.on("end", () => sink.end(new Error(`voice relay HTTP ${res.statusCode}: ${errorOf(text)}`)));
				return;
			}
			const mic = decodeURIComponent(String(res.headers["x-mic"] ?? "microphone"));
			sink.live(REMOTE ? `relay: ${mic}` : mic);
			res.on("data", (pcm: Buffer) => sink.data(pcm));
			res.on("end", () => sink.end());
			res.on("error", () => sink.end(new Error(`voice relay ${RELAY}: connection lost`)));
		},
	);
	const connected = watchConnect(req);
	req.on("error", (e) =>
		sink.end(
			connected()
				? new Error(`voice relay ${RELAY}: ${e.message}`)
				: new RelayDown(`voice relay ${RELAY} unreachable: ${e.message}`),
		),
	);
	req.flushHeaders();
	return { stop: () => void req.end(), kill: () => void req.destroy() };
}
