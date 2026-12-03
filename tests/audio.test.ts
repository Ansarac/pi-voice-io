import assert from "node:assert/strict";
import { test } from "node:test";
import { RECORD_RATE, rmsLevel, wav } from "../src/audio.ts";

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
