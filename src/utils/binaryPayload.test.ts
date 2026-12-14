import test from "node:test";
import assert from "node:assert/strict";
import { packBinaryPayload, unpackBinaryPayload } from "./binaryPayload";

test("packBinaryPayload and unpackBinaryPayload round-trip metadata and bytes", () => {
  const meta = { filename: "clip.mp4", mixMode: "duck" };
  const payload = new Uint8Array([10, 20, 30, 40, 50]);
  const packed = packBinaryPayload(meta, payload);
  const unpacked = unpackBinaryPayload<typeof meta>(packed);

  assert.deepEqual(unpacked.metadata, meta);
  assert.deepEqual(Array.from(unpacked.binaryData), [10, 20, 30, 40, 50]);
});
