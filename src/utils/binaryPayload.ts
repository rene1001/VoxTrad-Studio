/**
 * Lightweight binary framing helper:
 * [4-byte uint32 BE headerLength][UTF-8 JSON header][raw binary payload]
 * Allows sending video files alongside JSON metadata in a single request
 * without base64 overhead or multipart dependencies.
 */

export function packBinaryPayload(
  metadata: Record<string, unknown>,
  binaryData: Uint8Array
): Uint8Array {
  const encoder = new TextEncoder();
  const headerBytes = encoder.encode(JSON.stringify(metadata));
  const combined = new Uint8Array(4 + headerBytes.byteLength + binaryData.byteLength);
  const view = new DataView(combined.buffer);
  view.setUint32(0, headerBytes.byteLength, false);
  combined.set(headerBytes, 4);
  combined.set(binaryData, 4 + headerBytes.byteLength);
  return combined;
}

export function unpackBinaryPayload<T = Record<string, unknown>>(
  packed: Uint8Array
): { metadata: T; binaryData: Uint8Array } {
  if (packed.byteLength < 4) {
    throw new Error("Charge binaire invalide.");
  }
  const view = new DataView(packed.buffer, packed.byteOffset, packed.byteLength);
  const headerLength = view.getUint32(0, false);
  if (4 + headerLength > packed.byteLength) {
    throw new Error("En-tête binaire corrompu.");
  }
  const decoder = new TextDecoder();
  const headerBytes = packed.subarray(4, 4 + headerLength);
  const metadata = JSON.parse(decoder.decode(headerBytes)) as T;
  const binaryData = packed.subarray(4 + headerLength);
  return { metadata, binaryData };
}
