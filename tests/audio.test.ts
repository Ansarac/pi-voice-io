import assert from "node:assert/strict";
import { test } from "node:test";
import { RECORD_RATE, rmsLevel, splitPcm, wav } from "../src/audio.ts";

test("wav wraps 16-bit mono PCM in a 44-byte header", () => {
	const pcm = Buffer.alloc(3200 + 1); // an odd byte is dropped
	const file = wav(pcm);
	assert.equal(file.length, 44 + 3200);
	assert.equal(file.toString("ascii", 0, 4), "RIFF");
	assert.equal(file.toString("ascii", 8, 15), "WAVEfmt");
	assert.equal(file.readUInt32LE(24), RECORD_RATE);
	assert.equal(file.readUInt16LE(22), 1);
	assert.equal(file.readUInt32LE(40), 3200);
});

test("rmsLevel: silence is -100 dBFS, full scale about 0", () => {
	assert.equal(rmsLevel(Buffer.alloc(100)), -100);
	const loud = Buffer.alloc(100);
	for (let i = 0; i < 100; i += 2) loud.writeInt16LE(i % 4 ? -32768 : 32767, i);
	assert.ok(Math.abs(rmsLevel(loud)) < 0.01);
});

test("rmsLevel honours an offset into a split sample", () => {
	const pcm = Buffer.from([0x00, 0x00, 0x80, 0x00]);
	assert.equal(rmsLevel(pcm, 1), rmsLevel(Buffer.from([0x00, 0x80, 0x00])));
});

/** `secs` of loud 16 kHz PCM with silent 100 ms frames at the given seconds. */
function speech(secs: number, quiet: number[] = []): Buffer {
	const pcm = Buffer.alloc(secs * RECORD_RATE * 2);
	for (let i = 0; i < pcm.length; i += 2) pcm.writeInt16LE(i % 4 ? -8000 : 8000, i);
	for (const at of quiet) pcm.fill(0, Math.round(at * RECORD_RATE) * 2, Math.round((at + 0.1) * RECORD_RATE) * 2);
	return pcm;
}

test("splitPcm keeps audio within the limit in one piece", () => {
	const pcm = speech(10);
	assert.deepEqual(splitPcm(pcm, 10), [pcm]);
});

test("splitPcm cuts in the quietest frame before the limit, and loses nothing", () => {
	// Frames count back from each limit: 10 s, then 7.05 + 10 s.
	const pcm = speech(25, [7, 16.05]);
	const pieces = splitPcm(pcm, 10, 5);
	assert.deepEqual(pieces.map((p) => p.length / (RECORD_RATE * 2)), [7.05, 9.05, 8.9]);
	assert.ok(Buffer.concat(pieces).equals(pcm));
	for (const piece of pieces) assert.equal(piece.length % 2, 0);
});

test("splitPcm without a pause cuts in the last frame before the limit", () => {
	const pieces = splitPcm(speech(25), 10, 5);
	assert.deepEqual(pieces.map((p) => p.length / (RECORD_RATE * 2)), [9.95, 9.95, 5.1]);
});
