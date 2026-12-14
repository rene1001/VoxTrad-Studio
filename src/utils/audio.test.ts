import test from "node:test";
import assert from "node:assert/strict";
import {
  downsampleFloat32,
  float32ToInt16Pcm,
  int16PcmToBase64,
  pcm16Base64ToFloat32,
  encodeWavFromPcm16,
  formatAudioDuration,
  computeRmsLevel,
} from "./audio";

test("downsampleFloat32 halves buffer length when downsampling 48kHz to 16kHz (1/3)", () => {
  const input = new Float32Array(4800).fill(0.5);
  const out = downsampleFloat32(input, 48000, 16000);
  assert.equal(out.length, 1600);
  assert.ok(Math.abs(out[0] - 0.5) < 0.001);
});

test("float32 -> int16 -> base64 -> float32 round-trip preserves signal", () => {
  const original = new Float32Array([0, 0.5, -0.5, 1, -1]);
  const int16 = float32ToInt16Pcm(original);
  const b64 = int16PcmToBase64(int16);
  const decoded = pcm16Base64ToFloat32(b64);

  assert.equal(decoded.length, original.length);
  for (let i = 0; i < original.length; i++) {
    assert.ok(Math.abs(decoded[i] - original[i]) < 0.001);
  }
});

test("encodeWavFromPcm16 writes valid RIFF/WAVE header and payload", () => {
  const chunk1 = new Uint8Array([1, 2, 3, 4]);
  const chunk2 = new Uint8Array([5, 6]);
  const wav = encodeWavFromPcm16([chunk1, chunk2], 24000, 1);

  assert.equal(wav.byteLength, 44 + 6);
  const ascii = String.fromCharCode(wav[0], wav[1], wav[2], wav[3]);
  assert.equal(ascii, "RIFF");
  const wave = String.fromCharCode(wav[8], wav[9], wav[10], wav[11]);
  assert.equal(wave, "WAVE");

  const view = new DataView(wav.buffer);
  assert.equal(view.getUint32(24, true), 24000); // sampleRate
  assert.equal(view.getUint32(40, true), 6); // data size
  assert.equal(wav[44], 1);
  assert.equal(wav[49], 6);
});

test("formatAudioDuration formats mm:ss cleanly", () => {
  assert.equal(formatAudioDuration(0), "00:00");
  assert.equal(formatAudioDuration(9), "00:09");
  assert.equal(formatAudioDuration(75), "01:15");
  assert.equal(formatAudioDuration(-5), "00:00");
});

test("computeRmsLevel returns normalized value between 0 and 1", () => {
  assert.equal(computeRmsLevel(new Float32Array([0, 0, 0])), 0);
  assert.equal(computeRmsLevel(new Float32Array([1, -1, 1, -1])), 1);
});
